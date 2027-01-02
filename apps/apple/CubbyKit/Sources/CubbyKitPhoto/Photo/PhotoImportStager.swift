import CubbyKitCore
import Foundation
import OSLog
import Synchronization

public enum PhotoImportDuplicateChoice: Codable, Sendable, Hashable {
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
    /// What the suggestion engine ranked for this photo when the member confirmed it. Debugging
    /// evidence only, so it stays outside `analysis`, which the server compares by equality.
    public var suggestionSnapshot: ImageSuggestionSnapshot?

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

/// Every way a photo-import stage or commit can stop. A commit response is never replayed
/// automatically: an ambiguous outcome must be reconciled before anything is resent.
public enum PhotoImportCommitFailure: Error, LocalizedError, Sendable, Equatable {
    case unsupportedContentType(String)
    case stagingFailed([String])
    case invalidStageResponse(String)
    case commitNotApplied([ImageCode])
    case commitOutcomeUncertain([ImageCode])
    case commitInvariant([ImageCode])
    case stagedImagesExpired([ImageCode])
    /// The group cannot be split into server-sized chunks safely (a create draft spans chunks
    /// with no route to attach the later chunks to the created record). Nothing was sent.
    case invalidCommitPlan(String)
    /// The commit journal could not be written before sending, so nothing was sent.
    case journalNotPersisted(String)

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
        case .invalidCommitPlan:
            "These photos can't be added together in one go. Nothing was added; split them into smaller groups."
        case .journalNotPersisted:
            "Cubby couldn't save its progress on this device, so nothing was sent. Try again."
        }
    }
}

/// The server's per-request photo-import cap: `stage` items, `commit` images/creates and
/// `reconcile` image ids all accept at most 100 entries (`photo-import.contract.ts`).
public enum PhotoImportLimits {
    public static let maximumItemsPerRequest = 100
}

// MARK: - Staging

/// One staged image: either a fresh upload whose bytes are verified in R2, or an exact-SHA reuse
/// of an image Cubby already has (`reusedExisting`).
public struct PhotoStagedImage: Codable, Sendable, Hashable {
    public let imageID: ImageCode
    public let reusedExisting: Bool

    public init(imageID: ImageCode, reusedExisting: Bool) {
        self.imageID = imageID
        self.reusedExisting = reusedExisting
    }
}

/// A reusable staging cache shared by eager background staging (started while the member is
/// still choosing a destination) and every later per-group commit. Staging a client id twice
/// joins the first attempt instead of uploading the same bytes again, and a successful stage is
/// kept until a commit consumes it or the server reports it expired.
///
/// Exact-SHA reuse keeps its `.automatic` semantics: the server may answer `existing` only for an
/// exact hash match (perceptual matches are never conflated), and switching an item to
/// `.keepBoth` drops a reused entry so the next stage uploads a fresh copy.
public actor PhotoStagingSession {
    private static let logger = Logger(
        subsystem: Bundle.main.bundleIdentifier ?? "com.nickysemenza.cubby", category: "PhotoImportStage")

    public struct Item: Sendable {
        public let clientID: String
        public let file: PhotoFile
        public let analysis: PhotoLocalAnalysis
        public let duplicateChoice: PhotoImportDuplicateChoice

        public init(
            clientID: String, file: PhotoFile, analysis: PhotoLocalAnalysis,
            duplicateChoice: PhotoImportDuplicateChoice = .automatic
        ) {
            self.clientID = clientID
            self.file = file
            self.analysis = analysis
            self.duplicateChoice = duplicateChoice
        }
    }

    private let client: CubbyClient
    private let put: PresignedUpload.FilePut
    private let maximumConcurrentUploads: Int
    /// Every upload this session makes, whichever caller started it: a commit that joins eager
    /// staging sees the same bytes the eager pass sent.
    private let onUpload: (@Sendable (PhotoUploadEvent) -> Void)?
    private var staged: [String: PhotoStagedImage] = [:]
    private var parkedFresh: [String: PhotoStagedImage] = [:]
    private var inFlight: [String: Task<Void, Never>] = [:]
    /// Callers waiting for one photo another caller is uploading.
    private var waiting: [String: [AsyncStream<Void>.Continuation]] = [:]
    private var lastFailure: [String: PhotoImportCommitFailure] = [:]

    public init(
        client: CubbyClient,
        maximumConcurrentUploads: Int = 4,
        onUpload: (@Sendable (PhotoUploadEvent) -> Void)? = nil,
        put: @escaping PresignedUpload.FilePut = {
            try await PresignedUpload.putFile($0, to: $1, contentType: $2, onSent: $3)
        }
    ) {
        self.client = client
        self.maximumConcurrentUploads = max(1, maximumConcurrentUploads)
        self.onUpload = onUpload
        self.put = put
    }

    public func stagedImage(for clientID: String) -> PhotoStagedImage? { staged[clientID] }
    public var stagedImages: [String: PhotoStagedImage] { staged }

    /// Records an already staged image (a manifest handing its uploads to a bulk run, a journal
    /// recovered from disk).
    public func seed(_ image: PhotoStagedImage, for clientID: String) {
        staged[clientID] = image
        onUpload?(.reused(clientID))
    }

    /// Drops staged entries the server no longer has, so the next stage uploads fresh copies.
    public func forget(imageIDs: some Sequence<ImageCode>) {
        let dead = Set(imageIDs)
        staged = staged.filter { !dead.contains($0.value.imageID) }
        parkedFresh = parkedFresh.filter { !dead.contains($0.value.imageID) }
    }

    public func forget(clientIDs: some Sequence<String>) {
        for id in clientIDs {
            staged.removeValue(forKey: id)
            parkedFresh.removeValue(forKey: id)
        }
    }

    /// Stages every item not already staged (or in flight), chunked at the server's 100-item cap,
    /// and returns the staged image for each requested client id. Throws `.stagingFailed` naming
    /// the ids that still have no staged image; everything that did stage stays cached.
    @discardableResult
    public func stageIfNeeded(
        _ items: [Item], progress: (@Sendable (PhotoImportTransactionProgress) -> Void)? = nil
    ) async throws -> [String: PhotoStagedImage] {
        try Task.checkCancellation()
        guard Set(items.map(\.clientID)).count == items.count else {
            throw PhotoImportCommitFailure.invalidStageResponse("duplicate photo selection ID")
        }
        // Join eager staging already running for these ids before deciding what is missing.
        while let item = items.first(where: { inFlight[$0.clientID] != nil }) {
            try await settled(item.clientID)
        }
        applyDuplicateChoices(items)

        let unstaged = items.filter { staged[$0.clientID] == nil && inFlight[$0.clientID] == nil }
        if !unstaged.isEmpty {
            progress?(.staging)
            for item in unstaged {
                lastFailure.removeValue(forKey: item.clientID)
                onUpload?(.began(item.clientID, total: item.file.size))
            }
            let chunks = unstaged.chunked(into: PhotoImportLimits.maximumItemsPerRequest)
            let total = unstaged.count
            let completed = Mutex(0)
            let task = Task {
                for chunk in chunks {
                    guard !Task.isCancelled else { break }
                    await self.stageChunk(chunk) {
                        let done = completed.withLock { value -> Int in
                            value += 1
                            return value
                        }
                        progress?(.uploading(completed: done, total: total))
                    }
                }
            }
            for item in unstaged { inFlight[item.clientID] = task }
            await withTaskCancellationHandler {
                await task.value
            } onCancel: {
                task.cancel()
            }
            for item in unstaged where inFlight[item.clientID] == task { settle(item.clientID) }
        }
        try Task.checkCancellation()
        let missing = items.filter { staged[$0.clientID] == nil }.map(\.clientID)
        if let unsupported = missing.compactMap({ lastFailure[$0] }).first(where: {
            if case .unsupportedContentType = $0 { return true }
            return false
        }) {
            throw unsupported
        }
        guard missing.isEmpty else { throw PhotoImportCommitFailure.stagingFailed(missing.sorted()) }
        return Dictionary(
            items.compactMap { item in staged[item.clientID].map { (item.clientID, $0) } },
            uniquingKeysWith: { first, _ in first })
    }

    /// Waits for one photo another caller is uploading, not for the rest of that caller's photos.
    /// Cancelling this caller ends its wait at once and leaves the upload to its owner.
    private func settled(_ clientID: String) async throws {
        let (finished, continuation) = AsyncStream<Void>.makeStream()
        waiting[clientID, default: []].append(continuation)
        for await _ in finished {}
        try Task.checkCancellation()
    }

    private func settle(_ clientID: String) {
        inFlight.removeValue(forKey: clientID)
        for waiter in waiting.removeValue(forKey: clientID) ?? [] { waiter.finish() }
    }

    private func record(_ image: PhotoStagedImage, for clientID: String) {
        staged[clientID] = image
        settle(clientID)
    }

    /// `.reuse(id)` seeds the reused image; `.keepBoth` drops a reused entry (resending a reused,
    /// already-UPLOADED id with `keepBoth` is a guaranteed 412). A freshly uploaded entry is never
    /// dropped here — that would orphan a good staged upload.
    private func applyDuplicateChoices(_ items: [Item]) {
        for item in items {
            switch item.duplicateChoice {
            case .keepBoth:
                if staged[item.clientID]?.reusedExisting == true {
                    staged[item.clientID] = parkedFresh.removeValue(forKey: item.clientID)
                }
            case .reuse(let imageID):
                if let current = staged[item.clientID], !current.reusedExisting {
                    parkedFresh[item.clientID] = current
                }
                staged[item.clientID] = PhotoStagedImage(imageID: imageID, reusedExisting: true)
                onUpload?(.reused(item.clientID))
            case .automatic:
                break
            }
        }
    }

    private func stageChunk(_ items: [Item], onFileDone: @escaping @Sendable () -> Void) async {
        let stageItems: [PhotoImportStageInputItemsItem] = items.compactMap { item in
            guard let contentType = PhotoImportStaging.contentType(for: item.file.contentType) else {
                lastFailure[item.clientID] = .unsupportedContentType(item.file.contentType)
                return nil
            }
            guard let bytesHash = try? item.file.sha256(),
                bytesHash.caseInsensitiveCompare(item.analysis.sha256) == .orderedSame
            else {
                lastFailure[item.clientID] = .invalidStageResponse("analysis does not match file")
                return nil
            }
            return PhotoImportStaging.stageItem(
                clientID: item.clientID, file: item.file, contentType: contentType,
                sha256: item.analysis.sha256, perceptualHash: item.analysis.perceptualHash,
                sourceFingerprint: item.analysis.sourceFingerprint,
                allowExactReuse: item.duplicateChoice != .keepBoth)
        }
        guard !stageItems.isEmpty else { return }
        do {
            let response = try await client.stagePhotoImport(PhotoImportStageInput(items: stageItems))
            let submitted = Set(stageItems.map(\.clientId))
            let files = Dictionary(
                items.filter { submitted.contains($0.clientID) }.map { ($0.clientID, $0.file) },
                uniquingKeysWith: { first, _ in first })
            let partitioned = try PhotoImportStaging.partition(
                response, filesByID: files, invalidItemError: PhotoImportCommitFailure.invalidStageResponse)
            for existing in partitioned.existing {
                onUpload?(.reused(existing.id))
                record(
                    PhotoStagedImage(imageID: existing.imageID, reusedExisting: true), for: existing.id)
            }
            let onUpload = onUpload
            _ = await PresignedUpload.putFiles(
                partitioned.uploads, maxConcurrency: maximumConcurrentUploads, put: put,
                onSent: { transfer, sent in onUpload?(.sent(transfer.id, sent)) },
                onResult: { result in
                    if case .success = result.outcome {
                        onUpload?(.finished(result.id))
                        await self.record(
                            PhotoStagedImage(imageID: result.imageID, reusedExisting: false), for: result.id)
                    } else {
                        // Whoever waits for this photo can retry it now.
                        await self.settle(result.id)
                    }
                    onFileDone()
                })
        } catch {
            // stageIfNeeded still reports all missing IDs together and preserves successful uploads.
            if !error.isCancellation {
                let reason = PhotoImportRunUploader.failureCode(error)
                Self.logger.error(
                    "Photo staging request failed: \(reason, privacy: .public); \(error.userMessage, privacy: .private)"
                )
            }
        }
    }
}

// MARK: - Frozen commit payload

/// One photo's frozen commit instruction: everything the commit and its reconciliation need,
/// captured when the member confirmed the group, so later edits to the review sheet can never
/// change what an in-flight or queued commit sends. `Codable` so a queued or ambiguous commit
/// survives relaunch on disk.
public struct PhotoImportCommitItem: Codable, Sendable, Hashable {
    public enum Destination: Codable, Sendable, Hashable {
        case existing(candidateID: String)
        case create(draftID: String)
        case unattached
    }

    public let clientID: String
    public let staged: PhotoStagedImage
    public let routeID: String?
    public let sourceEntity: EntityKey?
    public let sourceID: String?
    public let destination: Destination
    /// Resolved at freeze time: `.automatic` becomes `.reuse` for an exact-SHA reuse, else
    /// `.keepBoth`.
    public let reuseExisting: Bool
    /// Nil in journals frozen before the member's choice was recorded.
    public let duplicateChoice: PhotoImportDuplicateChoice?
    public let replaceConfirmed: Bool
    public let analysis: PhotoLocalAnalysis
    public let suggestionSnapshot: ImageSuggestionSnapshot?

    public init(
        clientID: String, staged: PhotoStagedImage, routeID: String?, sourceEntity: EntityKey?,
        sourceID: String?, destination: Destination, reuseExisting: Bool, replaceConfirmed: Bool,
        analysis: PhotoLocalAnalysis, suggestionSnapshot: ImageSuggestionSnapshot? = nil,
        duplicateChoice: PhotoImportDuplicateChoice? = nil
    ) {
        self.clientID = clientID
        self.staged = staged
        self.routeID = routeID
        self.sourceEntity = sourceEntity
        self.sourceID = sourceID
        self.destination = destination
        self.reuseExisting = reuseExisting
        self.duplicateChoice = duplicateChoice
        self.replaceConfirmed = replaceConfirmed
        self.analysis = analysis
        self.suggestionSnapshot = suggestionSnapshot
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        clientID = try container.decode(String.self, forKey: .clientID)
        staged = try container.decode(PhotoStagedImage.self, forKey: .staged)
        routeID = try container.decodeIfPresent(String.self, forKey: .routeID)
        sourceEntity = try container.decodeIfPresent(EntityKey.self, forKey: .sourceEntity)
        sourceID = try container.decodeIfPresent(String.self, forKey: .sourceID)
        destination = try container.decode(Destination.self, forKey: .destination)
        reuseExisting = try container.decode(Bool.self, forKey: .reuseExisting)
        duplicateChoice = try container.decodeIfPresent(
            PhotoImportDuplicateChoice.self, forKey: .duplicateChoice)
        replaceConfirmed = try container.decode(Bool.self, forKey: .replaceConfirmed)
        analysis = try container.decode(PhotoLocalAnalysis.self, forKey: .analysis)
        // Debugging evidence: a queued commit saved before snapshots, or with an older snapshot
        // shape, must still commit.
        suggestionSnapshot = try? container.decodeIfPresent(
            ImageSuggestionSnapshot.self, forKey: .suggestionSnapshot)
    }

    /// The same instruction against a freshly staged copy of the photo (the previous staged
    /// image expired). `reuseExisting` follows the new stage unless the member chose keep-both.
    public func restaged(_ image: PhotoStagedImage) -> Self {
        Self(
            clientID: clientID, staged: image, routeID: routeID, sourceEntity: sourceEntity,
            sourceID: sourceID, destination: destination,
            reuseExisting: restageChoice != .keepBoth && image.reusedExisting,
            replaceConfirmed: replaceConfirmed,
            analysis: analysis, suggestionSnapshot: suggestionSnapshot, duplicateChoice: duplicateChoice)
    }

    var restageChoice: PhotoImportDuplicateChoice {
        duplicateChoice ?? (reuseExisting ? .automatic : .keepBoth)
    }

    public var isUnattached: Bool { destination == .unattached }
    public var createDraftID: String? {
        if case .create(let id) = destination { return id }
        return nil
    }
    public var candidateID: String? {
        if case .existing(let id) = destination { return id }
        return nil
    }
}

public struct PhotoImportCommitDraft: Codable, Sendable, Hashable {
    public let draftID: String
    public let routeID: String
    public let capturedAt: Date?
    public let body: [String: JSONValue]
}

/// One confirmed group's whole commit: its frozen items and create drafts.
public struct PhotoImportCommitPayload: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let deviceID: String?
    public let items: [PhotoImportCommitItem]
    public let drafts: [PhotoImportCommitDraft]

    public init(
        id: String = UUID().uuidString, deviceID: String?, items: [PhotoImportCommitItem],
        drafts: [PhotoImportCommitDraft]
    ) {
        self.id = id
        self.deviceID = deviceID
        self.items = items
        self.drafts = drafts
    }

    /// Freezes `batch` against its staged images. Throws `.invalidStageResponse` for an item that
    /// is not staged yet or names no destination.
    public static func freeze(
        _ batch: [PhotoImportBatchItem], staged: [String: PhotoStagedImage], deviceID: String?,
        id: String = UUID().uuidString
    ) throws -> Self {
        var drafts: [PhotoImportCommitDraft] = []
        var seenDrafts = Set<String>()
        let items = try batch.map { item -> PhotoImportCommitItem in
            guard let image = staged[item.clientID] else {
                throw PhotoImportCommitFailure.invalidStageResponse(item.clientID)
            }
            let destination: PhotoImportCommitItem.Destination
            if item.isUnattached {
                destination = .unattached
            } else if let candidateID = item.candidateID {
                destination = .existing(candidateID: candidateID)
            } else if let draftID = item.createDraftID {
                destination = .create(draftID: draftID)
                if seenDrafts.insert(draftID).inserted {
                    guard let routeID = item.createRouteID, let body = item.createBody else {
                        throw PhotoImportCommitFailure.invalidStageResponse("missing draft:\(draftID)")
                    }
                    drafts.append(
                        PhotoImportCommitDraft(
                            draftID: draftID, routeID: routeID, capturedAt: item.createCapturedAt, body: body)
                    )
                }
            } else {
                throw PhotoImportCommitFailure.invalidStageResponse("missing destination:\(item.clientID)")
            }
            let reuse: Bool =
                switch item.duplicateChoice {
                case .reuse: true
                case .keepBoth: false
                case .automatic: image.reusedExisting
                }
            return PhotoImportCommitItem(
                clientID: item.clientID, staged: image, routeID: item.routeID,
                sourceEntity: item.sourceEntity, sourceID: item.sourceID, destination: destination,
                reuseExisting: reuse, replaceConfirmed: item.replaceConfirmed, analysis: item.analysis,
                suggestionSnapshot: item.suggestionSnapshot, duplicateChoice: item.duplicateChoice)
        }
        return Self(id: id, deviceID: deviceID, items: items, drafts: drafts)
    }

    public var imageIDs: [ImageCode] {
        Array(Set(items.map(\.staged.imageID))).sorted { $0.rawValue < $1.rawValue }
    }
}

public struct PhotoImportCommitResult: Codable, Sendable, Hashable {
    public var committedClientIDs: [String]
    public var createdDestinations: [String: String]
    public var committedImageIDs: [String: ImageCode]

    public init(
        committedClientIDs: [String] = [], createdDestinations: [String: String] = [:],
        committedImageIDs: [String: ImageCode] = [:]
    ) {
        self.committedClientIDs = committedClientIDs
        self.createdDestinations = createdDestinations
        self.committedImageIDs = committedImageIDs
    }
}

// MARK: - Commit transaction

/// One immutable per-group commit. The payload never changes after construction; the journal
/// only records which chunks the server confirmed, which drafts it created, and whether a chunk's
/// outcome is ambiguous. A group larger than 100 photos commits in chunks: the chunk that first
/// carries a create draft creates it once, and every later chunk attaches through the existing
/// counterpart route to the confirmed destination id — so a split group never silently creates
/// several records.
///
/// An ambiguous chunk (transport loss, 5xx) is reconciled read-only before anything else is sent;
/// if reconciliation cannot settle it, `commit()` refuses to POST again until `reconcile()` does.
public actor PhotoImportCommitTransaction {
    public struct Journal: Codable, Sendable, Hashable {
        public let payload: PhotoImportCommitPayload
        public var committedClientIDs: Set<String> = []
        public var createdDestinations: [String: String] = [:]
        /// Client ids of a chunk whose commit was sent but whose outcome is unknown.
        public var ambiguousClientIDs: [String]?

        public init(payload: PhotoImportCommitPayload) {
            self.payload = payload
        }

        public init(
            payload: PhotoImportCommitPayload, committedClientIDs: Set<String>,
            createdDestinations: [String: String], ambiguousClientIDs: [String]?
        ) {
            self.payload = payload
            self.committedClientIDs = committedClientIDs
            self.createdDestinations = createdDestinations
            self.ambiguousClientIDs = ambiguousClientIDs
        }

        public var isComplete: Bool {
            committedClientIDs.count == Set(payload.items.map(\.clientID)).count
        }

        /// The same journal with expired staged images replaced by fresh ones. Confirmed items
        /// and created destinations are kept, so a retry only sends what never landed.
        public func replacingStaged(_ restaged: [String: PhotoStagedImage]) -> Self {
            let items = payload.items.map { item in
                guard !committedClientIDs.contains(item.clientID), let image = restaged[item.clientID] else {
                    return item
                }
                return item.restaged(image)
            }
            return Self(
                payload: PhotoImportCommitPayload(
                    id: payload.id, deviceID: payload.deviceID, items: items, drafts: payload.drafts),
                committedClientIDs: committedClientIDs, createdDestinations: createdDestinations,
                ambiguousClientIDs: ambiguousClientIDs)
        }

        public var result: PhotoImportCommitResult {
            PhotoImportCommitResult(
                committedClientIDs: payload.items.map(\.clientID).filter(committedClientIDs.contains),
                createdDestinations: createdDestinations,
                committedImageIDs: Dictionary(
                    payload.items.filter { committedClientIDs.contains($0.clientID) }.map {
                        ($0.clientID, $0.staged.imageID)
                    }, uniquingKeysWith: { first, _ in first }))
        }
    }

    /// `CubbyAPIError.reason` values that mean "the staged image row no longer exists" rather
    /// than a definite rejection of this request's content.
    static let staleStagedImageReasons: Set<String> = [
        "REFERENCED_RECORD_MISSING", "IMAGE_PRECONDITION_FAILED",
    ]

    public nonisolated let payload: PhotoImportCommitPayload
    public private(set) var journal: Journal
    private let client: CubbyClient
    private let chunkSize: Int
    private var operationInProgress = false
    /// Writes the journal durably. Throwing before a chunk is sent stops the commit before
    /// anything reaches the server.
    private let onJournal: (@Sendable (Journal) throws -> Void)?

    public init(
        payload: PhotoImportCommitPayload, client: CubbyClient,
        chunkSize: Int = PhotoImportLimits.maximumItemsPerRequest,
        onJournal: (@Sendable (Journal) throws -> Void)? = nil
    ) {
        self.init(
            journal: Journal(payload: payload), client: client, chunkSize: chunkSize,
            onJournal: onJournal)
    }

    /// Resumes a journal recovered from disk; an ambiguous chunk stays ambiguous until reconciled.
    public init(
        journal: Journal, client: CubbyClient, chunkSize: Int = PhotoImportLimits.maximumItemsPerRequest,
        onJournal: (@Sendable (Journal) throws -> Void)? = nil
    ) {
        self.payload = journal.payload
        self.journal = journal
        self.client = client
        self.chunkSize = max(1, min(chunkSize, PhotoImportLimits.maximumItemsPerRequest))
        self.onJournal = onJournal
    }

    /// The items in commit order: each create draft's photos stay contiguous so a draft is created
    /// in exactly one chunk, then the payload order otherwise.
    static func orderedItems(_ payload: PhotoImportCommitPayload) -> [PhotoImportCommitItem] {
        var order: [String] = []
        var groups: [String: [PhotoImportCommitItem]] = [:]
        for item in payload.items {
            let key = item.createDraftID.map { "draft:\($0)" } ?? "item:\(item.clientID)"
            if groups[key] == nil { order.append(key) }
            groups[key, default: []].append(item)
        }
        return order.flatMap { groups[$0] ?? [] }
    }

    /// Commits every chunk the journal has not confirmed yet. Returns the whole group's result.
    @discardableResult
    public func commit(
        progress: (@Sendable (PhotoImportTransactionProgress) -> Void)? = nil
    ) async throws -> PhotoImportCommitResult {
        try beginOperation()
        defer { operationInProgress = false }
        if let ambiguous = journal.ambiguousClientIDs {
            throw PhotoImportCommitFailure.commitOutcomeUncertain(imageIDs(for: ambiguous))
        }
        let pending = Self.orderedItems(payload).filter { !journal.committedClientIDs.contains($0.clientID) }
        // Plan and validate every chunk boundary before anything is sent.
        let chunks = Self.planChunks(pending, chunkSize: chunkSize)
        try Self.validate(chunks: chunks, payload: payload, createdDestinations: journal.createdDestinations)
        for chunk in chunks {
            try Task.checkCancellation()
            progress?(.committing)
            try await commitChunk(chunk)
        }
        return journal.result
    }

    /// Re-checks an ambiguous chunk without resending it. A confirmed chunk is recorded as
    /// committed (and a later `commit()` continues with the remaining chunks); `.commitNotApplied`
    /// clears the ambiguity so `commit()` may explicitly send it again.
    @discardableResult
    public func reconcile() async throws -> PhotoImportCommitResult {
        try beginOperation()
        defer { operationInProgress = false }
        guard let ambiguous = journal.ambiguousClientIDs else {
            if journal.isComplete { return journal.result }
            // Nothing was sent ambiguously: reconcile the remaining items read-only, one
            // server-sized chunk at a time, so a caller that lost its journal can still learn
            // whether they landed.
            let remaining = Self.orderedItems(payload).filter {
                !journal.committedClientIDs.contains($0.clientID)
            }
            for chunk in Self.planChunks(remaining, chunkSize: chunkSize) {
                try await reconcileChunk(attachable(chunk))
            }
            return journal.result
        }
        let items = Self.orderedItems(payload).filter { ambiguous.contains($0.clientID) }
        do {
            try await reconcileChunk(attachable(items))
        } catch PhotoImportCommitFailure.commitNotApplied(let ids) {
            journal.ambiguousClientIDs = nil
            persistAfterSend()
            throw PhotoImportCommitFailure.commitNotApplied(ids)
        }
        return journal.result
    }

    private func beginOperation() throws {
        guard !operationInProgress else {
            throw PhotoImportCommitFailure.commitOutcomeUncertain(payload.imageIDs)
        }
        operationInProgress = true
    }

    // MARK: Chunks

    /// Splits `items` (in `orderedItems` order) into server-sized chunks, keeping each create
    /// draft's photos together in one chunk whenever they fit. A draft larger than one chunk
    /// starts a fresh chunk and spills into the next ones.
    public static func planChunks(
        _ items: [PhotoImportCommitItem], chunkSize: Int = PhotoImportLimits.maximumItemsPerRequest
    ) -> [[PhotoImportCommitItem]] {
        let size = max(1, min(chunkSize, PhotoImportLimits.maximumItemsPerRequest))
        var groups: [[PhotoImportCommitItem]] = []
        for item in items {
            if let draftID = item.createDraftID, let last = groups.last?.last, last.createDraftID == draftID {
                groups[groups.count - 1].append(item)
            } else {
                groups.append([item])
            }
        }
        var chunks: [[PhotoImportCommitItem]] = []
        var current: [PhotoImportCommitItem] = []
        for group in groups {
            if current.count + group.count <= size {
                current += group
                continue
            }
            if !current.isEmpty { chunks.append(current) }
            current = []
            var rest = group[...]
            while rest.count > size {
                chunks.append(Array(rest.prefix(size)))
                rest = rest.dropFirst(size)
            }
            current = Array(rest)
        }
        if !current.isEmpty { chunks.append(current) }
        return chunks
    }

    /// Validates a whole group before it is queued or sent: every create draft that will span
    /// chunks needs a route that attaches the later chunks to the created record.
    public static func validate(
        _ payload: PhotoImportCommitPayload, chunkSize: Int = PhotoImportLimits.maximumItemsPerRequest
    ) throws {
        try validate(
            chunks: planChunks(orderedItems(payload), chunkSize: chunkSize), payload: payload,
            createdDestinations: [:])
    }

    /// A draft that spans chunks, or whose record an earlier chunk (or another job) already
    /// created, attaches its remaining photos through the continuation route. Refuse before
    /// sending anything when that route is missing.
    static func validate(
        chunks: [[PhotoImportCommitItem]], payload: PhotoImportCommitPayload,
        createdDestinations: [String: String]
    ) throws {
        var chunkCount: [String: Int] = [:]
        for chunk in chunks {
            for draftID in Set(chunk.compactMap(\.createDraftID)) { chunkCount[draftID, default: 0] += 1 }
        }
        let routes = Dictionary(
            payload.drafts.map { ($0.draftID, $0.routeID) }, uniquingKeysWith: { first, _ in first })
        for (draftID, count) in chunkCount {
            guard let routeID = routes[draftID] else {
                throw PhotoImportCommitFailure.invalidCommitPlan("missing draft:\(draftID)")
            }
            guard count > 1 || createdDestinations[draftID] != nil else { continue }
            guard existingCounterpart(forCreateRoute: routeID) != nil else {
                throw PhotoImportCommitFailure.invalidCommitPlan("no continuation route:\(routeID)")
            }
        }
    }

    /// The route that attaches more photos to a record a create route made: the matching
    /// `existingRelated` route from the same source, else the created type's own `self` route
    /// (e.g. a Location's new Garden entry continues through the Garden entry itself).
    static func existingCounterpart(forCreateRoute routeID: String) -> PhotoIngressRoute? {
        guard let create = PhotoImportCatalog.ingressRoutes.first(where: { $0.id == routeID }) else {
            return nil
        }
        let selfRoute = PhotoImportCatalog.ingressRoutes.first {
            $0.kind == .`self` && $0.source == create.target && $0.target == create.target && $0.enabled
        }
        switch create.kind {
        case .createSelf:
            return selfRoute
        case .createRelated:
            return PhotoImportCatalog.ingressRoutes.first {
                $0.kind == .existingRelated && $0.source == create.source && $0.target == create.target
                    && $0.relationPath == create.relationPath && $0.enabled
            } ?? selfRoute
        case .`self`, .existingRelated:
            return nil
        }
    }

    /// One chunk as it will be sent: a create item whose draft an earlier chunk already created
    /// becomes an existing attachment to the created record.
    private struct Attachable: Sendable {
        let item: PhotoImportCommitItem
        let routeID: String?
        let sourceEntity: EntityKey?
        let sourceID: String?
        let destination: PhotoImportCommitItem.Destination
    }

    private func attachable(_ items: [PhotoImportCommitItem]) throws -> [Attachable] {
        let draftsByID = Dictionary(
            payload.drafts.map { ($0.draftID, $0) }, uniquingKeysWith: { first, _ in first })
        return try items.map { item in
            guard let draftID = item.createDraftID, let createdID = journal.createdDestinations[draftID]
            else {
                return Attachable(
                    item: item, routeID: item.routeID, sourceEntity: item.sourceEntity,
                    sourceID: item.sourceID,
                    destination: item.destination)
            }
            guard let draft = draftsByID[draftID],
                let counterpart = Self.existingCounterpart(forCreateRoute: draft.routeID)
            else { throw PhotoImportCommitFailure.invalidCommitPlan("no continuation route:\(draftID)") }
            if counterpart.kind == .`self` {
                return Attachable(
                    item: item, routeID: counterpart.id, sourceEntity: counterpart.source,
                    sourceID: createdID,
                    destination: .existing(candidateID: createdID))
            }
            return Attachable(
                item: item, routeID: counterpart.id, sourceEntity: item.sourceEntity, sourceID: item.sourceID,
                destination: .existing(candidateID: createdID))
        }
    }

    private func commitChunk(_ items: [PhotoImportCommitItem]) async throws {
        let chunk = try attachable(items)
        let draftIDs = Set(
            chunk.compactMap { entry -> String? in
                if case .create(let id) = entry.destination { return id }
                return nil
            })
        let creates = payload.drafts.filter { draftIDs.contains($0.draftID) }.map {
            PhotoImportCommitInputCreatesItem(
                draftId: $0.draftID, routeId: $0.routeID, capturedAt: $0.capturedAt, body: $0.body)
        }
        let images = try chunk.map(wireItem)
        let clientIDs = items.map(\.clientID)
        journal.ambiguousClientIDs = clientIDs
        do {
            // Fail closed: the chunk is sent only once the journal marking it in flight is durable.
            try onJournal?(journal)
        } catch {
            journal.ambiguousClientIDs = nil
            throw PhotoImportCommitFailure.journalNotPersisted(String(describing: error))
        }
        do {
            let output = try await client.commitPhotoImport(
                PhotoImportCommitInput(deviceId: payload.deviceID, images: images, creates: creates))
            for created in output.createdDestinations
            where journal.createdDestinations[created.draftId] == nil {
                journal.createdDestinations[created.draftId] = created.id
            }
            journal.committedClientIDs.formUnion(clientIDs)
            journal.ambiguousClientIDs = nil
            persistAfterSend()
        } catch let apiError as CubbyAPIError where (400..<500).contains(apiError.status) {
            // A rejected 4xx has a definite outcome: never route it through ambiguous
            // reconciliation, and never report committed ids for it.
            journal.ambiguousClientIDs = nil
            persistAfterSend()
            if let reason = apiError.reason, Self.staleStagedImageReasons.contains(reason) {
                let missing: [ImageCode]
                do {
                    missing = try await client.reconcilePhotoImport(
                        .init(
                            imageIds: Array(Set(items.map(\.staged.imageID))).sorted {
                                $0.rawValue < $1.rawValue
                            })
                    ).missing
                } catch {
                    throw apiError
                }
                if !missing.isEmpty { throw PhotoImportCommitFailure.stagedImagesExpired(missing) }
            }
            throw apiError
        } catch is CancellationError where journal.ambiguousClientIDs != nil {
            // Cancelled mid-request: the server may still have committed. Keep it ambiguous.
            throw PhotoImportCommitFailure.commitOutcomeUncertain(imageIDs(for: clientIDs))
        } catch {
            let original = error
            do {
                try await reconcileChunk(chunk)
            } catch PhotoImportCommitFailure.commitNotApplied {
                journal.ambiguousClientIDs = nil
                persistAfterSend()
                throw original
            }
        }
    }

    /// Read-only: proves whether a sent chunk landed. Success records it committed (recovering a
    /// created draft's id from the new image's association); otherwise throws and leaves it
    /// ambiguous, except `.commitNotApplied` (every new image still pending).
    private func reconcileChunk(_ chunk: [Attachable]) async throws {
        guard !chunk.isEmpty else { return }
        let imageIDs = Array(Set(chunk.map(\.item.staged.imageID))).sorted { $0.rawValue < $1.rawValue }
        let reconciliation: PhotoImportReconcileOutput
        do {
            reconciliation = try await client.reconcilePhotoImport(.init(imageIds: imageIDs))
        } catch {
            throw PhotoImportCommitFailure.commitOutcomeUncertain(imageIDs)
        }
        // A missing row during read-only reconciliation cannot prove a sent request was rejected.
        guard reconciliation.missing.isEmpty,
            reconciliation.items.count == imageIDs.count,
            Set(reconciliation.items.map(\.imageId)) == Set(imageIDs)
        else { throw PhotoImportCommitFailure.commitOutcomeUncertain(imageIDs) }
        let details = Dictionary(
            reconciliation.items.map { ($0.imageId, $0) }, uniquingKeysWith: { first, _ in first })
        let fresh = Set(chunk.filter { !$0.item.staged.reusedExisting }.map(\.item.staged.imageID))
        let freshStatuses = fresh.compactMap { details[$0]?.status }
        if !freshStatuses.isEmpty, freshStatuses.allSatisfy({ $0 == .pending }) {
            throw PhotoImportCommitFailure.commitNotApplied(Array(fresh).sorted { $0.rawValue < $1.rawValue })
        }
        if freshStatuses.contains(.pending) || freshStatuses.contains(.failed) {
            throw PhotoImportCommitFailure.commitInvariant(imageIDs)
        }
        var recovered: [String: String] = [:]
        for entry in chunk {
            guard let detail = details[entry.item.staged.imageID] else {
                throw PhotoImportCommitFailure.commitInvariant(imageIDs)
            }
            switch entry.destination {
            case .unattached:
                // Existing uploaded status predates the request and cannot confirm its sighting.
                guard !entry.item.staged.reusedExisting else {
                    throw PhotoImportCommitFailure.commitOutcomeUncertain(imageIDs)
                }
                guard detail.status == .uploaded else {
                    throw PhotoImportCommitFailure.commitInvariant(imageIDs)
                }
            case .create(let draftID):
                guard let route = PhotoImportCatalog.ingressRoutes.first(where: { $0.id == entry.routeID })
                else {
                    throw PhotoImportCommitFailure.commitInvariant(imageIDs)
                }
                let associations = detail.associations.filter {
                    $0.entityKind.rawValue == route.target.rawValue
                }
                // An already-active image may carry an older association of the same type; without
                // a known created id that cannot prove this commit won.
                if entry.item.staged.reusedExisting {
                    throw PhotoImportCommitFailure.commitOutcomeUncertain(imageIDs)
                }
                let candidates = Set(associations.map(\.entityId))
                guard detail.status == .uploaded, candidates.count == 1, let created = candidates.first else {
                    throw PhotoImportCommitFailure.commitInvariant(imageIDs)
                }
                if let known = recovered[draftID], known != created {
                    throw PhotoImportCommitFailure.commitInvariant(imageIDs)
                }
                recovered[draftID] = created
            case .existing(let candidateID):
                guard let route = PhotoImportCatalog.ingressRoutes.first(where: { $0.id == entry.routeID })
                else {
                    throw PhotoImportCommitFailure.commitInvariant(imageIDs)
                }
                let associations = detail.associations.filter {
                    $0.entityKind.rawValue == route.target.rawValue
                }
                guard detail.status == .uploaded, associations.contains(where: { $0.entityId == candidateID })
                else { throw PhotoImportCommitFailure.commitInvariant(imageIDs) }
            }
        }
        for (draftID, created) in recovered where journal.createdDestinations[draftID] == nil {
            journal.createdDestinations[draftID] = created
        }
        journal.committedClientIDs.formUnion(chunk.map(\.item.clientID))
        journal.ambiguousClientIDs = nil
        persistAfterSend()
    }

    private func wireItem(_ entry: Attachable) throws -> PhotoImportCommitInputImagesItem {
        let source: PhotoImportCommitInputImagesItemSource?
        if let sourceEntity = entry.sourceEntity, let sourceID = entry.sourceID {
            guard
                let payloadEntity = PhotoImportCommitInputImagesItemSourceEntity.allCases.first(where: {
                    $0.rawValue == sourceEntity.rawValue
                })
            else {
                throw PhotoImportCommitFailure.invalidStageResponse(
                    "unsupported source:\(sourceEntity.rawValue)")
            }
            source = PhotoImportCommitInputImagesItemSource(entity: payloadEntity, id: sourceID)
        } else {
            source = nil
        }
        let destination: PhotoImportCommitInputImagesItemDestination =
            switch entry.destination {
            case .unattached: .unattached(PhotoImportCommitInputImagesItemDestinationVariant3())
            case .existing(let candidateID):
                .existing(PhotoImportCommitInputImagesItemDestinationVariant1(candidateId: candidateID))
            case .create(let draftID):
                .create(PhotoImportCommitInputImagesItemDestinationVariant2(draftId: draftID))
            }
        let item = entry.item
        return PhotoImportCommitInputImagesItem(
            clientId: item.clientID,
            imageId: item.staged.imageID,
            routeId: entry.destination == .unattached ? nil : entry.routeID,
            source: entry.destination == .unattached ? nil : source,
            destination: destination,
            duplicateDecision: item.reuseExisting ? .reuse : .keepBoth,
            replaceConfirmed: item.isUnattached ? false : item.replaceConfirmed,
            analysis: PhotoImportCommitPayloadEncoding.analysis(item.analysis),
            library: item.analysis.library.map {
                LibrarySightingBuilder.reportFields(for: $0, installationID: payload.deviceID ?? "unknown")
            },
            suggestionSnapshot: item.suggestionSnapshot)
    }

    private func imageIDs(for clientIDs: [String]) -> [ImageCode] {
        let ids = Set(clientIDs)
        return Array(Set(payload.items.filter { ids.contains($0.clientID) }.map(\.staged.imageID)))
            .sorted { $0.rawValue < $1.rawValue }
    }

    /// Records progress after a request settled. A failed write here is safe: the durable copy
    /// still marks the chunk in flight, so a relaunch reconciles it read-only instead of resending.
    /// The sink reports its own write failures.
    private func persistAfterSend() {
        do { try onJournal?(journal) } catch {}
    }
}

enum PhotoImportCommitPayloadEncoding {
    static func analysis(_ analysis: PhotoLocalAnalysis) -> PhotoImportCommitInputImagesItemAnalysis {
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

// MARK: - Compatibility wrapper

/// Compatibility shape over `PhotoStagingSession` + `PhotoImportCommitTransaction` for callers
/// that still commit a whole batch at once. Each `commit(_:)` call freezes its own items into a
/// fresh per-group transaction, so a later call never returns an earlier call's result for a
/// different batch: already-committed client ids are skipped (and reported), the rest commit.
/// Wave 2 removes this once the review sheet commits per group.
public actor PhotoImportTransaction {
    public typealias Failure = PhotoImportCommitFailure

    public let staging: PhotoStagingSession
    private let client: CubbyClient
    private let deviceID: String?
    private var committed: [String: ImageCode] = [:]
    private var unresolved: PhotoImportCommitTransaction?
    public var committedImageIDs: [String: ImageCode] { committed }

    public init(
        client: CubbyClient,
        maximumConcurrentUploads: Int = 4,
        deviceID: String? = nil,
        staging: PhotoStagingSession? = nil,
        put: @escaping PresignedUpload.FilePut = {
            try await PresignedUpload.putFile($0, to: $1, contentType: $2, onSent: $3)
        }
    ) {
        self.client = client
        self.deviceID = deviceID
        self.staging =
            staging
            ?? PhotoStagingSession(
                client: client, maximumConcurrentUploads: maximumConcurrentUploads, put: put)
    }

    public func commit(
        _ items: [PhotoImportBatchItem],
        progress: (@Sendable (PhotoImportTransactionProgress) -> Void)? = nil
    ) async throws -> [String] {
        try Task.checkCancellation()
        let remaining = items.filter { committed[$0.clientID] == nil }
        guard !remaining.isEmpty else { return items.map(\.clientID) }
        if let unresolved {
            let pending = Set(await unresolved.journal.ambiguousClientIDs ?? [])
            if !pending.isDisjoint(with: remaining.map(\.clientID)) {
                throw Failure.commitOutcomeUncertain(unresolved.payload.imageIDs)
            }
        }
        let staged = try await staging.stageIfNeeded(
            remaining.map {
                PhotoStagingSession.Item(
                    clientID: $0.clientID, file: $0.file, analysis: $0.analysis,
                    duplicateChoice: $0.duplicateChoice)
            }, progress: progress)
        try Task.checkCancellation()
        let payload = try PhotoImportCommitPayload.freeze(remaining, staged: staged, deviceID: deviceID)
        let transaction = PhotoImportCommitTransaction(payload: payload, client: client)
        do {
            record(try await transaction.commit(progress: progress))
            unresolved = nil
        } catch let failure as Failure {
            record(await transaction.journal.result)
            switch failure {
            case .stagedImagesExpired(let missing):
                await staging.forget(imageIDs: missing)
            case .commitOutcomeUncertain, .commitInvariant:
                unresolved = transaction
            default:
                break
            }
            throw failure
        } catch {
            record(await transaction.journal.result)
            throw error
        }
        return items.map(\.clientID)
    }

    /// Re-checks an ambiguous or offline commit without resending the write. A successful
    /// reconciliation is remembered, so a later `commit(_:)` of the same items does not re-POST.
    public func reconcile(_ items: [PhotoImportBatchItem]) async throws -> [String] {
        let remaining = items.filter { committed[$0.clientID] == nil }
        guard !remaining.isEmpty else { return items.map(\.clientID) }
        let transaction: PhotoImportCommitTransaction
        if let unresolved {
            transaction = unresolved
        } else {
            var staged: [String: PhotoStagedImage] = [:]
            for item in remaining {
                staged[item.clientID] = await staging.stagedImage(for: item.clientID)
            }
            transaction = PhotoImportCommitTransaction(
                payload: try PhotoImportCommitPayload.freeze(remaining, staged: staged, deviceID: deviceID),
                client: client)
        }
        do {
            record(try await transaction.reconcile())
        } catch let failure as Failure {
            if case .stagedImagesExpired(let missing) = failure {
                await staging.forget(imageIDs: missing)
                unresolved = nil
            }
            if case .commitNotApplied = failure { unresolved = nil }
            throw failure
        }
        guard remaining.allSatisfy({ committed[$0.clientID] != nil }) else {
            throw Failure.commitInvariant(transaction.payload.imageIDs)
        }
        unresolved = nil
        return items.map(\.clientID)
    }

    private func record(_ result: PhotoImportCommitResult) {
        for (clientID, imageID) in result.committedImageIDs { committed[clientID] = imageID }
    }
}

/// Shared staging wire helpers used by both bulk run uploads (`PhotoImportRunUploader`) and
/// manifest-backed review staging (`PhotoStagingSession`).
enum PhotoImportStaging {
    struct Partition: Sendable {
        var existing: [(id: String, imageID: ImageCode)] = []
        var uploads: [PresignedUpload.FileTransfer] = []
        var failed: [String] = []
    }

    static func contentType(for mimeType: String) -> PhotoImportStageInputItemsItemContentType? {
        PhotoImportStageInputItemsItemContentType.allCases.first { $0.rawValue == mimeType }
    }

    static func stageItem(
        clientID: String,
        file: PhotoFile,
        contentType: PhotoImportStageInputItemsItemContentType,
        sha256: String,
        perceptualHash: PerceptualHash64?,
        sourceFingerprint: SourceFingerprint?,
        allowExactReuse: Bool?
    ) -> PhotoImportStageInputItemsItem {
        PhotoImportStageInputItemsItem(
            clientId: clientID,
            filename: file.filename,
            contentType: contentType,
            size: file.size,
            width: file.width,
            height: file.height,
            sha256: sha256,
            perceptualHash: perceptualHash?.hex,
            sourceFingerprint: sourceFingerprint.map {
                .init(hash: $0.hash.hex, aspectRatio: $0.aspectRatio)
            },
            allowExactReuse: allowExactReuse)
    }

    static func partition(
        _ response: PhotoImportStageOutput,
        filesByID: [String: PhotoFile],
        invalidItemError: (String) -> any Error
    ) throws -> Partition {
        var result = Partition()
        var remaining = Set(filesByID.keys)
        for item in response.items {
            switch item {
            case .existing(let existing):
                guard remaining.remove(existing.clientId) != nil else {
                    throw invalidItemError(existing.clientId)
                }
                result.existing.append((existing.clientId, existing.imageId))
            case .upload(let upload):
                guard remaining.remove(upload.clientId) != nil, let file = filesByID[upload.clientId],
                    let url = URL(string: upload.uploadUrl)
                else { throw invalidItemError(upload.clientId) }
                result.uploads.append(
                    PresignedUpload.FileTransfer(
                        id: upload.clientId, imageID: upload.imageId, url: url, file: file))
            case .failed(let failure):
                guard remaining.remove(failure.clientId) != nil else {
                    throw invalidItemError(failure.clientId)
                }
                result.failed.append(failure.clientId)
            case .unrecognized(let raw):
                throw UnsupportedNativeResponse(context: "Photo staging", raw: raw)
            }
        }
        if let missing = remaining.sorted().first { throw invalidItemError(missing) }
        return result
    }
}
