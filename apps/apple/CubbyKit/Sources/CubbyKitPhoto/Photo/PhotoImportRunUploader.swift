import CubbyKitCore
import Foundation
import OSLog
import Observation

/// One ordered photo bound for a bulk import-run upload: materialized bytes and no per-photo
/// destination — the run itself is the destination. `id` is the picker's stable client-side key;
/// the uploader derives each photo's `position` from its index in the array passed to
/// `upload(_:runID:createRun:progress:)`, so callers never assign positions themselves.
public struct PhotoImportRunPhoto: Sendable {
    /// An image the review sheet already staged (and uploaded) for this photo, so the run
    /// finalizes it instead of staging and uploading the same bytes again.
    public struct Staged: Sendable, Hashable {
        public let imageID: ImageCode
        public let sha256: String

        public init(imageID: ImageCode, sha256: String) {
            self.imageID = imageID
            self.sha256 = sha256
        }
    }

    public let id: String
    public let file: PhotoFile
    public let provenance: PhotoAnalysisProvenance
    public let library: ImageSightingReportFields?
    /// On-device analysis the review sheet already ran; recorded as is instead of re-running
    /// Vision on the background lane.
    public let analysis: PhotoLocalAnalysis?
    public let staged: Staged?

    public init(
        id: String, file: PhotoFile, provenance: PhotoAnalysisProvenance,
        library: ImageSightingReportFields? = nil, analysis: PhotoLocalAnalysis? = nil, staged: Staged? = nil
    ) {
        self.id = id
        self.file = file
        self.provenance = provenance
        self.library = library
        self.analysis = analysis
        self.staged = staged
    }
}

/// Bulk-uploads up to `SharedConstants.photoRunImageLimit` photos into one `photo_inventory`
/// import run: creates the run (or attaches to an existing one), chunks the ordered selection by the server's 100-image cap, stages and PUTs
/// each chunk, finalizes it, and then runs on-device Vision analysis in the background and posts
/// each result. There is no grouping or per-photo review — the manifest-based
/// `PhotoImportTransaction` owns that flow; this is the plain "select N photos, done" path.
///
/// State (`staged`/`finalizedIDs`/`analyzedIDs`) persists across calls, so calling
/// `upload(_:runID:createRun:progress:)` again with the same photos after a thrown error resumes:
/// already-staged bytes are not re-PUT, already-finalized images are not re-sent, and the
/// previously created run is reused rather than starting a second one. `finalize` is idempotent
/// server-side (a resend answers `alreadyFinalized`), so a chunk that fails after its bytes
/// uploaded needs only its `finalize` call retried, never the PUT.
public actor PhotoImportRunUploader {
    /// The server accepts at most 100 images per `finalize` call (`photoImportFinalizeInput`); the
    /// same cap is used for `stage` chunking here so a chunk's stage and finalize calls line up
    /// one-to-one.
    static let chunkSize = 100
    private static let logger = Logger(
        subsystem: Bundle.main.bundleIdentifier ?? "com.nickysemenza.cubby", category: "PhotoImportUpload")

    public struct Progress: Sendable, Equatable {
        public var total: Int = 0
        public var uploaded: Int = 0
        public var transferred: Int = 0
        public var waitingReason: String?
        public var analyzed: Int = 0
        public var excluded: Int = 0
        public var remaining: Int = 0
        public var analysisPending: Int = 0
        public var failedIDs: Set<String> = []
    }

    public enum Failure: Error, LocalizedError, Sendable, Equatable {
        /// Neither an existing run id nor `createRun` inputs were given.
        case missingRunTarget
        case unsupportedContentType(String)
        /// Staging or uploading bytes failed for these client ids; already-staged photos in the
        /// same chunk are unaffected and are not retried.
        case stagingFailed([String])
        case invalidStageResponse(String)
        case duplicatePhotoID
        case incompatibleRetry

        public var errorDescription: String? {
            switch self {
            case .missingRunTarget:
                "Cubby needs either an existing run or the details for a new one."
            case .unsupportedContentType(let type):
                "\(type) photos are not supported."
            case .stagingFailed:
                "Some photos could not be staged. Retry to continue from where this left off."
            case .invalidStageResponse:
                "Cubby returned an invalid photo staging response."
            case .duplicatePhotoID:
                "Each photo in an import must have a distinct selection ID."
            case .incompatibleRetry:
                "This upload belongs to a different batch or photo selection."
            }
        }
    }

    private struct StagedUpload: Sendable {
        let imageID: ImageCode
        let sha256: String
    }

    private let waitForConditions: PhotoImportConditions.Wait?
    private let waitingReason: (@Sendable () -> String?)?
    private var waits: [UUID: String] = [:]
    private let checkpointURL: URL?
    private let selectionCheckpointURL: URL?
    private var checkpoint: PhotoImportRunCheckpoint?
    private var checkpointRetired = false
    private var createRunIntent: PhotoImportCreateRunInput?
    private var uploadInProgress = false
    private var admissionAttempted = false
    private var admitted = false
    private var sealed = false
    private var positionOffset = 0
    private var legacy = false
    private var activeBatchID: String
    private let logID = UUID()
    private let client: CubbyClient
    private var loginBound = false
    private var originatingLogin: Int?
    private let put: PresignedUpload.FilePut
    private let cancelUploads: @Sendable ([URL]) async -> Void
    private let maximumConcurrentUploads: Int
    private let analysisConcurrency: Int
    /// Injectable so tests can substitute a fast fake instead of running real Vision requests;
    /// production leaves the default, a background-lane `LocalPhotoAnalyzer` per photo, which
    /// yields `PhotoVisionGate.shared` to the review sheet.
    private let analyze: @Sendable (PhotoAnalysisInput) async throws -> PhotoLocalAnalysis
    /// Polled before each analysis dispatch, never mid-flight — a bulk run is a bounded batch, not
    /// a continuous sweep, so this only delays starting the next photo. Defaults to
    /// `ProcessInfo` directly: the thermal/power gate protocols in `PhotoClassificationSweep`
    /// (CubbyFeatures' CubbyAppCore) are app-layer types CubbyKit cannot import, so this
    /// reimplements the same two-condition check rather than sharing it across the module boundary.
    private let systemConditionsFavorable: @Sendable () -> Bool

    public private(set) var runID: RunShortcode?
    private var photos: [PhotoImportRunPhoto] = []
    private var positions: [String: Int] = [:]
    private var staged: [String: StagedUpload] = [:]
    private var invalidatedStaging: Set<ImageCode> = []
    private var pendingUploads: [String: PhotoImportRunCheckpoint.Pending] = [:]
    private var finalizedIDs: Set<String> = []
    private var analyzedIDs: Set<String> = []
    private var excludedIDs: Set<String> = []
    private var analysisExcludedIDs: Set<String> = []
    private var uploadFailures: Set<String> = []
    private var analysisFailures: Set<String> = []
    /// Chains device-work reports onto one another so they reach the server in the order
    /// `analyzeOne` issued them (`queued` before `running` before `failed`) without making any of
    /// them block the caller: each report is scheduled after the previous one settles, but
    /// `reportDeviceWork` itself returns immediately.
    private var pendingReport: Task<Void, Never>?

    // Only UUID batch keys are suitable for logging. Checkpoint names and caller-supplied
    // identifiers can contain local data.
    private var diagnosticBatchID: String { (UUID(uuidString: activeBatchID) ?? logID).uuidString }

    private func logFailure(_ stage: String, error: any Error) {
        let reason = Self.failureCode(error)
        Self.logger.error(
            "batch=\(self.diagnosticBatchID, privacy: .public) stage=\(stage, privacy: .public) outcome=\(reason, privacy: .public)"
        )
    }

    static func failureCode(_ error: any Error) -> String {
        if error.isCancellation { return "cancelled" }
        if let error = error as? CubbyAPIError { return "HTTP \(error.status)" }
        if let error = error as? URLError { return "URL error \(error.errorCode)" }
        if let error = error as? CocoaError { return "file error \(error.errorCode)" }
        return String(describing: type(of: error))
    }

    private func withStage<Result>(
        _ stage: String, count: Int, _ operation: () async throws -> Result
    ) async throws -> Result {
        let batch = diagnosticBatchID
        Self.logger.notice(
            "batch=\(batch, privacy: .public) stage=\(stage, privacy: .public) count=\(count) started"
        )
        do {
            let result = try await operation()
            Self.logger.notice(
                "batch=\(batch, privacy: .public) stage=\(stage, privacy: .public) count=\(count) completed"
            )
            return result
        } catch {
            logFailure(stage, error: error)
            throw error
        }
    }

    public init(
        client: CubbyClient,
        checkpointURL: URL? = nil,
        selectionCheckpointURL: URL? = nil,
        waitForConditions: PhotoImportConditions.Wait? = nil,
        waitingReason: (@Sendable () -> String?)? = nil,
        maximumConcurrentUploads: Int = 4,
        analysisConcurrency: Int = 2,
        systemConditionsFavorable: @escaping @Sendable () -> Bool = {
            let info = ProcessInfo.processInfo
            return !info.isLowPowerModeEnabled
                && info.thermalState.rawValue < ProcessInfo.ThermalState.serious.rawValue
        },
        cancelUploads: @escaping @Sendable ([URL]) async -> Void = { _ in },
        put: @escaping PresignedUpload.FilePut = {
            try await PresignedUpload.putFile($0, to: $1, contentType: $2)
        },
        analyze: @escaping @Sendable (PhotoAnalysisInput) async throws -> PhotoLocalAnalysis = {
            try await LocalPhotoAnalyzer(lane: .background).analyze($0)
        }
    ) {
        self.client = client
        self.checkpointURL = checkpointURL
        self.selectionCheckpointURL = selectionCheckpointURL
        self.activeBatchID = checkpointURL?.deletingPathExtension().lastPathComponent ?? UUID().uuidString
        self.waitForConditions = waitForConditions
        self.waitingReason = waitingReason
        self.maximumConcurrentUploads = max(1, maximumConcurrentUploads)
        self.analysisConcurrency = max(1, min(2, analysisConcurrency))
        self.systemConditionsFavorable = systemConditionsFavorable
        self.put = put
        self.cancelUploads = cancelUploads
        self.analyze = analyze
    }

    public var progress: Progress {
        Progress(
            total: photos.count, uploaded: finalizedIDs.count, transferred: staged.count,
            waitingReason: waits.values.sorted().first, analyzed: analyzedIDs.count,
            excluded: excludedIDs.count,
            remaining: max(0, photos.count - finalizedIDs.count - excludedIDs.count),
            analysisPending: finalizedIDs.subtracting(analyzedIDs).subtracting(analysisExcludedIDs).count,
            failedIDs: uploadFailures.union(analysisFailures))
    }

    private func saveCheckpoint() throws {
        guard !checkpointRetired, let checkpointURL, var checkpoint else { return }
        checkpoint.runID = runID
        checkpoint.admissionAttempted = admissionAttempted
        checkpoint.admitted = admitted
        checkpoint.sealed = sealed
        checkpoint.positionOffset = positionOffset
        checkpoint.legacy = legacy
        checkpoint.uploaded = staged.mapValues {
            PhotoImportRunCheckpoint.Uploaded(imageID: $0.imageID, sha256: $0.sha256)
        }
        checkpoint.pending = pendingUploads
        checkpoint.finalized = finalizedIDs
        checkpoint.analyzed = analyzedIDs
        checkpoint.excluded = excludedIDs
        checkpoint.analysisExcluded = analysisExcludedIDs
        self.checkpoint = checkpoint
        do {
            try checkpoint.save(at: checkpointURL)
        } catch {
            logFailure("save checkpoint", error: error)
            throw error
        }
    }

    private func discardSettledCheckpoint() throws {
        guard !checkpointRetired, let checkpointURL, checkpoint != nil,
            (checkpoint?.cancelled == true && (!admitted && !admissionAttempted || sealed))
                || (sealed && finalizedIDs.count + excludedIDs.count == photos.count
                    && finalizedIDs.subtracting(analyzedIDs).subtracting(analysisExcludedIDs).isEmpty)
        else { return }
        try saveCheckpoint()
        try checkpoint?.removeSettledFiles(at: checkpointURL)
        checkpointRetired = true
    }

    public func recordCancellationIntent() throws {
        if checkpoint == nil, let checkpointURL, !checkpointRetired {
            do {
                let state = try JSONDecoder().decode(
                    PhotoImportRunCheckpoint.self, from: Data(contentsOf: checkpointURL))
                let restored = try state.materializedPhotos(at: checkpointURL)
                try Self.validateUniqueIDs(restored)
                checkpoint = state
                applyCheckpoint(state)
                photos = restored
                positions = Dictionary(
                    uniqueKeysWithValues: photos.enumerated().map { ($1.id, positionOffset + $0) })
            } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
                // A selection cancelled before its first run checkpoint has no server work.
            }
        }
        checkpoint?.cancelled = true
        try saveCheckpoint()
    }

    private func checkOriginatingLogin() async throws {
        try Task.checkCancellation()
        let current = await client.credentials.currentLogin()?.number
        try Task.checkCancellation()
        if loginBound {
            guard current == originatingLogin else { throw CancellationError() }
        } else {
            originatingLogin = current
            loginBound = true
        }
    }

    public func cancelRemaining() async throws {
        try await checkOriginatingLogin()
        try recordCancellationIntent()
        await cancelUploads(photos.filter { pendingUploads[$0.id] != nil }.map { $0.file.url })
        try await checkOriginatingLogin()
        if admissionAttempted, !admitted {
            let resolved = try await resolveRun(
                runID: runID, createRun: checkpoint?.createRun ?? createRunIntent)
            if !admitted {
                try await checkOriginatingLogin()
                let admission = try await client.admitPhotoImportBatch(
                    .init(
                        runId: resolved, clientBatchId: activeBatchID, imageCount: photos.count))
                positionOffset = admission.positionOffset
                legacy = admission.lifecycle.processor == nil
                positions = Dictionary(
                    uniqueKeysWithValues: photos.enumerated().map { ($1.id, positionOffset + $0) })
                admitted = true
                try saveCheckpoint()
            }
        }
        if let runID, admitted, !sealed {
            let ready = photos.filter { staged[$0.id] != nil && !finalizedIDs.contains($0.id) }
            // `finalize` accepts at most 100 images per request, so a large cancelled run settles
            // chunk by chunk; each confirmed chunk is checkpointed before the next is sent.
            for chunk in ready.chunked(into: Self.chunkSize) {
                let images = try chunk.map { photo -> PhotoImportFinalizeImage in
                    guard let upload = staged[photo.id], let position = positions[photo.id] else {
                        throw Failure.invalidStageResponse(photo.id)
                    }
                    return PhotoImportFinalizeImage(
                        imageId: upload.imageID, position: position,
                        sha256: upload.sha256, width: photo.file.width, height: photo.file.height,
                        library: photo.library)
                }
                var input = PhotoImportFinalizeInput(runId: runID, images: images)
                input.clientBatchId = legacy ? nil : activeBatchID
                try await checkOriginatingLogin()
                _ = try await client.finalizePhotoRun(input)
                finalizedIDs.formUnion(chunk.map(\.id))
                try saveCheckpoint()
            }
            try await checkOriginatingLogin()
            _ = try await client.sealPhotoImportBatch(
                PhotoImportSealBatchInput(runId: runID, clientBatchId: activeBatchID))
            sealed = true
            excludedIDs.formUnion(photos.filter { !finalizedIDs.contains($0.id) }.map(\.id))
            uploadFailures.subtract(excludedIDs)
            try saveCheckpoint()
        }
        try discardSettledCheckpoint()
    }

    private func applyCheckpoint(_ state: PhotoImportRunCheckpoint) {
        runID = state.runID
        activeBatchID = state.clientBatchID
        legacy = state.legacy
        admissionAttempted = state.admissionAttempted ?? false
        admitted = state.admitted
        sealed = state.sealed
        positionOffset = state.positionOffset
        staged = state.uploaded.mapValues { StagedUpload(imageID: $0.imageID, sha256: $0.sha256) }
        pendingUploads = state.pending
        finalizedIDs = state.finalized
        analyzedIDs = state.analyzed
        excludedIDs = state.excluded
        analysisExcludedIDs = state.analysisExcluded
    }

    public func settleCancellation() async throws {
        guard let checkpointURL else { throw Failure.missingRunTarget }
        let state = try JSONDecoder().decode(
            PhotoImportRunCheckpoint.self, from: Data(contentsOf: checkpointURL))
        guard state.cancelled else { return }
        checkpoint = state
        applyCheckpoint(state)
        photos = try state.materializedPhotos(at: checkpointURL)
        try Self.validateUniqueIDs(photos)
        positions = Dictionary(uniqueKeysWithValues: photos.enumerated().map { ($1.id, positionOffset + $0) })
        try await cancelRemaining()
    }

    public func recover() async throws -> RunShortcode {
        guard let checkpointURL else { throw Failure.missingRunTarget }
        let state = try JSONDecoder().decode(
            PhotoImportRunCheckpoint.self, from: Data(contentsOf: checkpointURL))
        guard !state.cancelled else { throw CancellationError() }
        return try await upload(
            state.materializedPhotos(at: checkpointURL), runID: state.runID, createRun: state.createRun)
    }

    fileprivate var snapshot:
        (
            progress: Progress, runID: RunShortcode?, imported: Set<String>,
            analysisFailures: [PhotoImportRunPhoto], uploadFailures: [PhotoImportRunPhoto], sealed: Bool
        )
    {
        (progress, runID, importedPhotoIDs, failedAnalysisPhotos, failedUploadPhotos, sealed)
    }

    public var importedPhotoIDs: Set<String> { finalizedIDs }

    public var failedUploadPhotos: [PhotoImportRunPhoto] {
        photos.filter { uploadFailures.contains($0.id) }
    }

    public func retryPhoto(_ id: String, report: (@Sendable (Progress) -> Void)? = nil) async throws {
        guard let runID, let photo = photos.first(where: { $0.id == id }) else {
            throw Failure.missingRunTarget
        }
        if !finalizedIDs.contains(id) { try await processChunk([photo], runID: runID, report: report) }
        report?(progress)
        try await uploadRemainingChunks(runID: runID, excludingKnownFailures: true, report: report)
        try await sealIfSettled(runID: runID)
        await analyzeRemaining(report: report)
        try saveCheckpoint()
        try discardSettledCheckpoint()
    }

    public func continueWithoutFailedUploads(report: (@Sendable (Progress) -> Void)? = nil) async throws {
        guard let runID else { throw Failure.missingRunTarget }
        excludedIDs.formUnion(uploadFailures.filter { staged[$0] == nil })
        uploadFailures.subtract(excludedIDs)
        try saveCheckpoint()
        try await uploadRemainingChunks(runID: runID, report: report)
        try await sealIfSettled(runID: runID)
        await analyzeRemaining(report: report)
        try saveCheckpoint()
        try discardSettledCheckpoint()
    }

    private func sealIfSettled(runID: RunShortcode) async throws {
        guard progress.remaining == 0 else { return }
        if !sealed {
            _ = try await withStage("seal batch", count: photos.count) {
                try await client.sealPhotoImportBatch(.init(runId: runID, clientBatchId: activeBatchID))
            }
            sealed = true
        }
        try saveCheckpoint()
    }

    public func skipFailedAnalysis() throws {
        analysisExcludedIDs.formUnion(analysisFailures)
        analysisFailures.removeAll()
        try saveCheckpoint()
        try discardSettledCheckpoint()
    }

    /// The run's photos whose local analysis failed, for a retry list — `progress.failedIDs`
    /// also includes upload failures, but only these are worth an analysis-only retry
    /// (`retryFailedAnalysis`).
    public var failedAnalysisPhotos: [PhotoImportRunPhoto] {
        photos.filter { analysisFailures.contains($0.id) }
    }

    /// Uploads `photos` in picker order, creating a run first when `runID` is `nil` (from
    /// `createRun`), then finalizes every chunk and runs background analysis. Returns the run id.
    /// A retry (same photos, `runID`/`createRun` may be omitted) resumes using the id and
    /// per-photo state a prior call already recorded.
    @discardableResult
    public func upload(
        _ photos: [PhotoImportRunPhoto],
        runID: RunShortcode? = nil,
        createRun: PhotoImportCreateRunInput? = nil,
        performLocalAnalysis: Bool = true,
        notificationsRequested: Bool = false,
        progress reportProgress: (@Sendable (Progress) -> Void)? = nil
    ) async throws -> RunShortcode {
        guard !uploadInProgress else { throw Failure.incompatibleRetry }
        uploadInProgress = true
        defer { uploadInProgress = false }
        try await checkOriginatingLogin()
        try Self.validateUniqueIDs(photos)
        do {
            if let checkpointURL, checkpoint == nil {
                if FileManager.default.fileExists(atPath: checkpointURL.path) {
                    checkpoint = try JSONDecoder().decode(
                        PhotoImportRunCheckpoint.self, from: Data(contentsOf: checkpointURL))
                } else {
                    checkpoint = try PhotoImportRunCheckpoint.prepare(
                        photos, runID: runID, createRun: createRun,
                        clientBatchID: createRun?.clientBatchId ?? activeBatchID,
                        notificationsRequested: notificationsRequested, at: checkpointURL)
                }
                if let checkpoint {
                    applyCheckpoint(checkpoint)
                }
            }
        } catch {
            logFailure("open checkpoint", error: error)
            throw error
        }
        let storedRunID = self.runID
        if let runID, let storedRunID, runID != storedRunID { throw Failure.incompatibleRetry }
        if let createRun {
            if checkpoint != nil || createRunIntent != nil || admissionAttempted || admitted {
                guard createRun.clientBatchId == activeBatchID else { throw Failure.incompatibleRetry }
            } else {
                activeBatchID = createRun.clientBatchId
            }
            if createRunIntent == nil { createRunIntent = checkpoint?.createRun ?? createRun }
        }
        if checkpointRetired {
            guard checkpoint?.cancelled != true else { throw CancellationError() }
            guard let storedRunID, photos.isEmpty || self.photos.map(\.id) == photos.map(\.id)
            else { throw Failure.incompatibleRetry }
            return storedRunID
        }
        let restored =
            try checkpointURL.flatMap { url in try checkpoint?.materializedPhotos(at: url) } ?? photos
        try Self.validateUniqueIDs(restored)
        if checkpoint == nil, !self.photos.isEmpty {
            guard self.photos.count == restored.count,
                zip(self.photos, restored).allSatisfy({ old, new in
                    old.id == new.id
                        && (old.file.url == new.file.url
                            || FileManager.default.contentsEqual(
                                atPath: old.file.url.path, andPath: new.file.url.path))
                })
            else { throw Failure.incompatibleRetry }
        }
        if checkpoint != nil, let selectionCheckpointURL {
            let selectionFiles = selectionCheckpointURL.deletingPathExtension().appendingPathExtension(
                "files")
            let selectionExists = FileManager.default.fileExists(atPath: selectionCheckpointURL.path)
            if selectionExists || FileManager.default.fileExists(atPath: selectionFiles.path) {
                for photo in restored {
                    let actualSize = try photo.file.url.resourceValues(forKeys: [.fileSizeKey]).fileSize
                    let hash = try photo.file.sha256()
                    let expectedHash = staged[photo.id]?.sha256 ?? pendingUploads[photo.id]?.sha256
                    guard actualSize == photo.file.size, expectedHash.map({ $0 == hash }) ?? true else {
                        throw Failure.incompatibleRetry
                    }
                }
            }
            if FileManager.default.fileExists(atPath: selectionFiles.path) {
                try FileManager.default.removeItem(at: selectionFiles)
            }
            if selectionExists {
                try FileManager.default.removeItem(at: selectionCheckpointURL)
            }
        }
        // The checkpoint restores files but not the review sheet's cached analysis or staged
        // images; carry those over from the caller's photos by id.
        let supplied = Dictionary(photos.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        self.photos = restored.map { photo in
            guard let source = supplied[photo.id], source.analysis != nil || source.staged != nil else {
                return photo
            }
            guard let hash = try? photo.file.sha256() else { return photo }
            return PhotoImportRunPhoto(
                id: photo.id, file: photo.file, provenance: photo.provenance, library: photo.library,
                analysis: source.analysis?.sha256 == hash ? source.analysis : nil,
                staged: source.staged?.sha256 == hash ? source.staged : nil)
        }
        try seedPreparedStaging()
        positions = Dictionary(
            uniqueKeysWithValues: self.photos.enumerated().map { ($1.id, positionOffset + $0) })
        let resolvedRunID = try await resolveRun(
            runID: runID, createRun: checkpoint?.createRun ?? createRunIntent)
        try Task.checkCancellation()
        if !admitted {
            admissionAttempted = true
            try saveCheckpoint()
            let admission = try await withStage("admit batch", count: self.photos.count) {
                try await client.admitPhotoImportBatch(
                    .init(runId: resolvedRunID, clientBatchId: activeBatchID, imageCount: self.photos.count))
            }
            positionOffset = admission.positionOffset
            legacy = admission.lifecycle.processor == nil
            positions = Dictionary(
                uniqueKeysWithValues: self.photos.enumerated().map { ($1.id, positionOffset + $0) })
            admitted = true
            try saveCheckpoint()
        }
        try await uploadRemainingChunks(runID: resolvedRunID, report: reportProgress)
        try Task.checkCancellation()
        try await sealIfSettled(runID: resolvedRunID)
        reportProgress?(progress)
        if performLocalAnalysis {
            await analyzeRemaining(report: reportProgress)
            try discardSettledCheckpoint()
        }
        return resolvedRunID
    }

    /// Records images the review sheet already staged as this run's uploads, so they are
    /// finalized without another stage or PUT, and checkpoints them before any network call.
    private static func validateUniqueIDs(_ photos: [PhotoImportRunPhoto]) throws {
        guard Set(photos.map(\.id)).count == photos.count else { throw Failure.duplicatePhotoID }
    }

    private func seedPreparedStaging() throws {
        for photo in photos {
            guard let prepared = photo.staged, staged[photo.id] == nil, !finalizedIDs.contains(photo.id),
                !invalidatedStaging.contains(prepared.imageID)
            else { continue }
            staged[photo.id] = StagedUpload(imageID: prepared.imageID, sha256: prepared.sha256)
            pendingUploads.removeValue(forKey: photo.id)
        }
        // Also retries an earlier checkpoint write before any network work resumes.
        try saveCheckpoint()
    }

    private func resolveRun(
        runID: RunShortcode?, createRun: PhotoImportCreateRunInput?
    ) async throws -> RunShortcode {
        if let existing = self.runID { return existing }
        if let runID {
            self.runID = runID
            return runID
        }
        guard let createRun else { throw Failure.missingRunTarget }
        admissionAttempted = true
        try saveCheckpoint()
        let output = try await withStage("create run", count: photos.count) {
            try await client.createPhotoRun(createRun)
        }
        self.runID = output.runId
        admitted = true
        try saveCheckpoint()
        return output.runId
    }

    private func uploadRemainingChunks(
        runID: RunShortcode, excludingKnownFailures: Bool = false, report: (@Sendable (Progress) -> Void)?
    ) async throws {
        let pending = photos.filter {
            !finalizedIDs.contains($0.id) && !excludedIDs.contains($0.id)
                && (!excludingKnownFailures || !uploadFailures.contains($0.id) || staged[$0.id] != nil)
        }
        for chunk in pending.chunked(into: Self.chunkSize) {
            try Task.checkCancellation()
            report?(progress)
            try await processChunk(chunk, runID: runID, report: report)
            report?(progress)
        }
    }

    private func processChunk(
        _ chunk: [PhotoImportRunPhoto], runID: RunShortcode, report: (@Sendable (Progress) -> Void)?
    ) async throws {
        try saveCheckpoint()
        let toStage = chunk.filter { staged[$0.id] == nil }
        if !toStage.isEmpty {
            try await stageAndUpload(toStage, runID: runID, report: report)
        }
        let toFinalize = chunk.filter { !finalizedIDs.contains($0.id) && staged[$0.id] != nil }
        guard !toFinalize.isEmpty else {
            try Task.checkCancellation()
            throw Failure.stagingFailed(chunk.map(\.id).sorted())
        }
        let images = try toFinalize.map { photo -> PhotoImportFinalizeImage in
            guard let entry = staged[photo.id], let position = positions[photo.id] else {
                throw Failure.invalidStageResponse(photo.id)
            }
            return PhotoImportFinalizeImage(
                imageId: entry.imageID, position: position, sha256: entry.sha256,
                width: photo.file.width, height: photo.file.height, library: photo.library)
        }
        do {
            // A submitted id always comes back in exactly one of `finalized`/`alreadyFinalized`
            // (the server's contract); a non-throwing response means every id in this chunk is
            // confirmed, so there is no need to reconcile the two arrays against `toFinalize`.
            var input = PhotoImportFinalizeInput(runId: runID, images: images)
            input.clientBatchId = legacy ? nil : activeBatchID
            _ = try await withStage("finalize images", count: images.count) {
                try await client.finalizePhotoRun(input)
            }
        } catch {
            uploadFailures.formUnion(toFinalize.map(\.id))
            if let apiError = error as? CubbyAPIError,
                let reason = apiError.reason,
                PhotoImportCommitTransaction.staleStagedImageReasons.contains(reason),
                let evidence = try? await client.reconcilePhotoImport(.init(imageIds: images.map(\.imageId)))
            {
                let requested = Set(images.map(\.imageId))
                var invalid = Set(evidence.missing).union(
                    evidence.items.filter { $0.status == .failed }.map(\.imageId))
                // The endpoint can identify a bad object while its row is still pending.
                // Match only explicit messages for the submitted pending row.
                if reason == "IMAGE_PRECONDITION_FAILED", let message = apiError.detail?.message {
                    for item in evidence.items
                    where item.status == .pending && requested.contains(item.imageId) {
                        let prefix = "Staged bytes for \(item.imageId.rawValue)"
                        if ["are unavailable", "changed size", "do not match their local analysis"].contains(
                            where: { message == "\(prefix) \($0)" })
                        {
                            invalid.insert(item.imageId)
                        }
                    }
                }
                for photo in toFinalize where staged[photo.id].map({ invalid.contains($0.imageID) }) == true {
                    if let upload = staged[photo.id] { invalidatedStaging.insert(upload.imageID) }
                    staged.removeValue(forKey: photo.id)
                }
                try saveCheckpoint()
            }
            throw error
        }
        for photo in toFinalize {
            finalizedIDs.insert(photo.id)
            uploadFailures.remove(photo.id)
        }
        try saveCheckpoint()
        try Task.checkCancellation()
        let failed = chunk.filter { !finalizedIDs.contains($0.id) }.map(\.id)
        if !failed.isEmpty { throw Failure.stagingFailed(failed.sorted()) }
    }

    private func stageAndUpload(
        _ photos: [PhotoImportRunPhoto], runID: RunShortcode, report: (@Sendable (Progress) -> Void)?,
        renewExpiredPresigns: Bool = true
    ) async throws {
        let resumingIDs = Set(photos.filter { pendingUploads[$0.id] != nil }.map(\.id))
        var hashes: [String: String] = [:]
        var fileFailures: [String: Int] = [:]
        for photo in photos {
            try Task.checkCancellation()
            do {
                let hash = try photo.file.sha256()
                if let pending = pendingUploads[photo.id], pending.sha256 != hash {
                    uploadFailures.insert(photo.id)
                    continue
                }
                hashes[photo.id] = hash
            } catch {
                uploadFailures.insert(photo.id)
                fileFailures[Self.failureCode(error), default: 0] += 1
            }
        }
        logFailures("read files", counts: fileFailures)
        let newItems = try photos.filter { hashes[$0.id] != nil && pendingUploads[$0.id] == nil }
            .map {
                photo -> PhotoImportStageInputItemsItem in
                try Task.checkCancellation()
                guard let contentType = PhotoImportStaging.contentType(for: photo.file.contentType)
                else {
                    let error = Failure.unsupportedContentType(photo.file.contentType)
                    logFailure("prepare stage request", error: error)
                    throw error
                }
                let perceptualHash =
                    photo.analysis?.perceptualHash
                    ?? (try? PerceptualHash64.compute(fileURL: photo.file.url))
                return PhotoImportStageInputItemsItem(
                    clientId: photo.id, filename: photo.file.filename, contentType: contentType,
                    size: photo.file.size, width: photo.file.width, height: photo.file.height,
                    sha256: hashes[photo.id] ?? "", perceptualHash: perceptualHash?.hex,
                    sourceFingerprint: photo.analysis?.sourceFingerprint.map {
                        .init(hash: $0.hash.hex, aspectRatio: $0.aspectRatio)
                    })
            }
        let submitted = Set(newItems.map(\.clientId))
        let filesByID = Dictionary(
            uniqueKeysWithValues: photos.filter { submitted.contains($0.id) }.map { ($0.id, $0.file) })
        var uploads: [PresignedUpload.FileTransfer] = photos.compactMap { photo in
            guard hashes[photo.id] != nil else { return nil }
            return pendingUploads[photo.id].map {
                PresignedUpload.FileTransfer(
                    id: photo.id, imageID: $0.imageID, url: $0.url, file: photo.file)
            }
        }

        if !newItems.isEmpty {
            try await withStage("wait to stage", count: newItems.count) {
                try await awaitDeviceConditions(report: report)
            }
            let partitioned = try await withStage("stage images", count: newItems.count) {
                let response = try await client.stagePhotoImport(.init(items: newItems, runId: runID))
                return try PhotoImportStaging.partition(
                    response, filesByID: filesByID, invalidItemError: Failure.invalidStageResponse)
            }
            logFailures("stage images", counts: ["server rejected item": partitioned.failed.count])
            for existing in partitioned.existing {
                staged[existing.id] = StagedUpload(
                    imageID: existing.imageID, sha256: hashes[existing.id] ?? "")
            }
            for transfer in partitioned.uploads {
                pendingUploads[transfer.id] = PhotoImportRunCheckpoint.Pending(
                    imageID: transfer.imageID, sha256: hashes[transfer.id] ?? "", url: transfer.url)
                uploads.append(transfer)
            }
            uploadFailures.formUnion(partitioned.failed)
        }

        try saveCheckpoint()
        guard !uploads.isEmpty else { return }
        let batch = diagnosticBatchID
        Self.logger.notice(
            "batch=\(batch, privacy: .public) stage=transfer images count=\(uploads.count) resuming=\(resumingIDs.count) started"
        )
        let hashesByID = hashes
        let uploadResults = await PresignedUpload.putFiles(
            uploads, maxConcurrency: maximumConcurrentUploads, put: put,
            beforeUpload: { transfer in
                if !resumingIDs.contains(transfer.id) {
                    try await self.awaitDeviceConditions(report: report)
                }
            },
            onResult: { result in
                await self.recordUploadResult(result, sha256: hashesByID[result.id] ?? "", report: report)
            })
        // No finalize may proceed until all confirmed PUTs are durable.
        try saveCheckpoint()
        var transferFailures: [String: Int] = [:]
        var transferred = 0
        for result in uploadResults {
            switch result.outcome {
            case .success: transferred += 1
            case .failure(let error):
                transferFailures[Self.failureCode(error), default: 0] += 1
            }
        }
        Self.logger.notice(
            "batch=\(batch, privacy: .public) stage=transfer images completed=\(transferred) attempted=\(uploadResults.count)"
        )
        logFailures("transfer images", counts: transferFailures)
        if renewExpiredPresigns, !Task.isCancelled {
            let expiredIDs = Set(
                uploadResults.compactMap { result -> String? in
                    guard case .failure(let error) = result.outcome,
                        let response = error as? CubbyAPIError, response.status == 403,
                        let url = uploads.first(where: { $0.id == result.id })?.url,
                        PresignedUpload.isExpired(url)
                    else { return nil }
                    return result.id
                })
            if !expiredIDs.isEmpty {
                Self.logger.notice(
                    "batch=\(batch, privacy: .public) stage=renew expired grants count=\(expiredIDs.count)"
                )
                // Consume the old background result first; renewing before it finishes could
                // incorrectly apply an old object's completed PUT to a newly staged Image.
                for id in expiredIDs { pendingUploads.removeValue(forKey: id) }
                try saveCheckpoint()
                try await stageAndUpload(
                    photos.filter { expiredIDs.contains($0.id) },
                    runID: runID, report: report, renewExpiredPresigns: false)
            }
        }
    }

    private func logFailures(_ stage: String, counts: [String: Int]) {
        for (reason, count) in counts where count > 0 {
            Self.logger.error(
                "batch=\(self.diagnosticBatchID, privacy: .public) stage=\(stage, privacy: .public) outcome=\(reason, privacy: .public) count=\(count)"
            )
        }
    }

    private func recordUploadResult(
        _ result: PresignedUpload.FileTransferResult,
        sha256: String,
        report: (@Sendable (Progress) -> Void)?
    ) {
        if case .success = result.outcome {
            staged[result.id] = StagedUpload(imageID: result.imageID, sha256: sha256)
            uploadFailures.remove(result.id)
            pendingUploads.removeValue(forKey: result.id)
        } else if case .failure(let error) = result.outcome, !error.isCancellation {
            uploadFailures.insert(result.id)
        }
        // The enclosing transfer operation verifies persistence again before finalizing.
        try? saveCheckpoint()
        report?(progress)
    }

    private func awaitDeviceConditions(
        report: (@Sendable (Progress) -> Void)?, wait: PhotoImportConditions.Wait? = nil
    ) async throws {
        guard let wait = wait ?? waitForConditions else { return }
        let id = UUID()
        reportWaitingReason(waitingReason?(), id: id, report: report)
        defer { reportWaitingReason(nil, id: id, report: report) }
        try await wait { reason in await self.reportWaitingReason(reason, id: id, report: report) }
    }

    private func reportWaitingReason(
        _ reason: String?, id: UUID, report: (@Sendable (Progress) -> Void)?
    ) {
        waits[id] = reason
        report?(progress)
    }

    private func analyzeRemaining(report: (@Sendable (Progress) -> Void)?) async {
        let pending = photos.filter {
            finalizedIDs.contains($0.id) && !analyzedIDs.contains($0.id)
                && !analysisExcludedIDs.contains($0.id)
        }
        await runAnalysis(pending, report: report)
    }

    /// Re-runs local analysis for exactly the photos currently in `analysisFailures`, ignoring
    /// anything already analyzed or never finalized. The uploader's own per-photo state means
    /// this is a plain re-queue of just those photos, not a second full pass over the run.
    public func retryFailedAnalysis(report: (@Sendable (Progress) -> Void)? = nil) async {
        let pending = photos.filter { analysisFailures.contains($0.id) }
        await runAnalysis(pending, report: report)
        try? saveCheckpoint()
        try? discardSettledCheckpoint()
    }

    private func runAnalysis(
        _ pending: [PhotoImportRunPhoto], report: (@Sendable (Progress) -> Void)?
    ) async {
        guard !pending.isEmpty else { return }
        if let runID {
            for photo in pending {
                if let imageID = staged[photo.id]?.imageID {
                    reportDeviceWork(runID: runID, image: imageID, state: .queued)
                }
            }
        }
        _ = await pending.concurrentMap(limit: analysisConcurrency) { _ in
            report?(progress)
        } _: { photo in
            do {
                try await self.awaitDeviceConditions(report: report)
                await self.analyzeOne(photo, report: report)
            } catch is CancellationError {
                return
            } catch {
                await self.recordAnalysisFailure(photo, error: error)
            }
        }
    }

    private func recordAnalysisFailure(
        _ photo: PhotoImportRunPhoto, imageID: ImageCode? = nil, error: any Error
    ) {
        analysisFailures.insert(photo.id)
        if let runID, let imageID = imageID ?? staged[photo.id]?.imageID {
            reportDeviceWork(
                runID: runID, image: imageID, state: .failed,
                error: Self.deviceWorkErrorDescription(error))
        }
    }

    private func analyzeOne(_ photo: PhotoImportRunPhoto, report: (@Sendable (Progress) -> Void)?) async {
        guard let entry = staged[photo.id] else { return }
        if let runID {
            reportDeviceWork(runID: runID, image: entry.imageID, state: .running)
        }
        do {
            if !systemConditionsFavorable() {
                if let runID { reportDeviceWork(runID: runID, image: entry.imageID, state: .paused) }
                try await awaitDeviceConditions(
                    report: report,
                    wait: waitForConditions ?? { changed in
                        try await PhotoImportConditions.shared.wait(report: changed)
                    })
            }
            try Task.checkCancellation()
            let analysis: PhotoLocalAnalysis
            if let cached = photo.analysis {
                analysis = cached
            } else {
                analysis = try await analyze(
                    PhotoAnalysisInput(id: photo.id, file: photo.file, provenance: photo.provenance))
            }
            _ = try await client.recordImageAnalysis(
                entry.imageID, ImageAnalysisOutputValue(analysis))
            // Completion is optional: the server already marks this target completed when it
            // records the analysis above, so posting it again here would be redundant.
        } catch is CancellationError {
            return
        } catch {
            // Best-effort: analysis runs in the background after the photo is already imported, so
            // a Vision or network failure on one photo is recorded and skipped rather than aborting
            // the rest of the batch.
            recordAnalysisFailure(photo, imageID: entry.imageID, error: error)
            return
        }
        analyzedIDs.insert(photo.id)
        analysisFailures.remove(photo.id)
        // The post succeeded. Retry only the local write, never report the remote work as failed.
        try? saveCheckpoint()
    }

    /// Fires a best-effort device-work status report without waiting for it or letting it affect
    /// analysis: chained after any report already in flight (so `queued`/`running`/`paused`/
    /// `failed` for one photo reach the server in the order they were reported), never retried,
    /// and never able to block or abort the pipeline that queued it (`try?` swallows the result).
    private func reportDeviceWork(
        runID: RunShortcode, image: ImageCode, state: RunTargetDeviceWorkState, error: String? = nil
    ) {
        let client = client
        let login = originatingLogin
        let previous = pendingReport
        pendingReport = Task {
            _ = await previous?.value
            guard !Task.isCancelled, await client.credentials.currentLogin()?.number == login else { return }
            _ = try? await client.reportRunDeviceWork(run: runID, image: image, state: state, error: error)
        }
    }

    /// Returns once every device-work report issued so far has settled.
    func reportsSettled() async {
        await pendingReport?.waitUnlessCancelled()
    }

    /// A short, PII-free description for a `failed` device-work report: a Vision or Photos error's
    /// `localizedDescription` can carry on-device detail (file paths, asset identifiers), so this
    /// keeps only the error's type name (plus the HTTP status for an API error).
    private static func deviceWorkErrorDescription(_ error: any Error) -> String {
        if let error = error as? CubbyAPIError { return "HTTP \(error.status)" }
        return String(describing: type(of: error))
    }
}

extension Array {
    fileprivate func chunked(into size: Int) -> [[Element]] {
        guard size > 0 else { return isEmpty ? [] : [self] }
        return stride(from: 0, to: count, by: size).map { Array(self[$0..<Swift.min($0 + size, count)]) }
    }
}

/// The `@Observable` state one screen binds to for a bulk import-run upload: owns one
/// `PhotoImportRunUploader` and republishes its `Progress` on the main actor as the background
/// upload/analysis work reports it, matching the `Task { @MainActor in ... }` bridge
/// `PhotoImportManifest.updateProgress` uses for `PhotoImportTransaction`.
@MainActor
@Observable
public final class PhotoImportRunSession {
    public enum Phase: Sendable, Equatable {
        case idle
        case running
        case complete
        case cancelled
        case interrupted
        case failed(String)
    }

    public private(set) var phase: Phase = .idle
    public private(set) var progress = PhotoImportRunUploader.Progress()
    public private(set) var runID: RunShortcode?
    public private(set) var importedPhotoIDs: Set<String> = []
    /// The photos whose local analysis failed, for the "needs retry" list — mirrors the actor's
    /// `failedAnalysisPhotos` after every progress update.
    public private(set) var failedAnalysisPhotos: [PhotoImportRunPhoto] = []
    public private(set) var failedUploadPhotos: [PhotoImportRunPhoto] = []

    private let uploader: PhotoImportRunUploader
    private let reportDiagnostic: @MainActor (any Error) -> Void
    private var task: Task<Void, Never>?
    private var cancellationTask: Task<Void, Never>?
    private var interruptionRequested = false
    private var targetRunID: RunShortcode?
    private var createRunInput: PhotoImportCreateRunInput?

    public init(
        uploader: PhotoImportRunUploader,
        reportDiagnostic: @escaping @MainActor (any Error) -> Void = { _ in }
    ) {
        self.uploader = uploader
        self.reportDiagnostic = reportDiagnostic
    }

    public var isRunning: Bool { phase == .running }
    public var hasActiveWork: Bool { task != nil || cancellationTask != nil }
    public var canRetry: Bool {
        if case .failed = phase { return true }
        return false
    }
    public var canRetryAnalysis: Bool {
        phase == .complete && task == nil && !failedAnalysisPhotos.isEmpty
    }

    /// Starts (or, called again after `.failed`/`.cancelled` with the same `photos`, resumes) the
    /// upload. A no-op while already running.
    public func start(
        _ photos: [PhotoImportRunPhoto],
        runID: RunShortcode? = nil,
        createRun: PhotoImportCreateRunInput? = nil,
        notificationsRequested: Bool = false
    ) {
        guard !hasActiveWork else { return }
        if let runID { targetRunID = runID }
        if let createRun { createRunInput = createRun }
        progress.total = photos.count
        interruptionRequested = false
        phase = .running
        let uploader = uploader
        let targetRunID = targetRunID
        let createRunInput = createRunInput
        task = Task { [self] in
            do {
                _ = try await withProgress { report in
                    try await uploader.upload(
                        photos, runID: targetRunID, createRun: createRunInput,
                        notificationsRequested: notificationsRequested, progress: report)
                }
                phase = .complete
            } catch  where error.isCancellation {
                if interruptionRequested {
                    phase = .interrupted
                } else if await uploader.snapshot.sealed {
                    phase = .complete
                } else {
                    phase = .cancelled
                }
            } catch {
                reportDiagnostic(error)
                phase = .failed(error.userMessage)
            }
            task = nil
        }
    }

    /// Coalesces updates from parallel transfers and drains them before publishing the final state.
    private func withProgress<Result>(
        _ work: (@escaping @Sendable (PhotoImportRunUploader.Progress) -> Void) async throws -> Result
    ) async rethrows -> Result {
        let (updates, continuation) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        let observer = Task { @MainActor in
            for await _ in updates { await syncFromUploader() }
        }
        do {
            let result = try await work { _ in continuation.yield(()) }
            continuation.finish()
            await observer.value
            await syncFromUploader()
            return result
        } catch {
            continuation.finish()
            await observer.value
            await syncFromUploader()
            throw error
        }
    }

    private func syncFromUploader() async {
        let state = await uploader.snapshot
        progress = state.progress
        runID = state.runID
        importedPhotoIDs = state.imported
        failedAnalysisPhotos = state.analysisFailures
        failedUploadPhotos = state.uploadFailures
        if phase == .running, state.sealed, state.progress.remaining == 0 {
            phase = .complete
        }
    }

    public func retryPhoto(_ id: String) {
        guard !hasActiveWork else { return }
        phase = .running
        task = Task { [self] in
            do {
                try await withProgress { report in try await uploader.retryPhoto(id, report: report) }
                phase =
                    await uploader.failedUploadPhotos.isEmpty
                    ? .complete : .failed("Some photos still need a retry.")
            } catch {
                reportDiagnostic(error)
                phase = .failed(error.userMessage)
            }
            task = nil
        }
    }

    public func continueWithoutFailedUploads() {
        guard !hasActiveWork else { return }
        phase = .running
        task = Task { [self] in
            do {
                try await withProgress { report in
                    try await uploader.continueWithoutFailedUploads(report: report)
                }
                phase = .complete
            } catch {
                reportDiagnostic(error)
                phase = .failed(error.userMessage)
            }
            task = nil
        }
    }

    public func skipFailedAnalysis() {
        guard !hasActiveWork else { return }
        task = Task { [self] in
            do { try await uploader.skipFailedAnalysis() } catch { reportDiagnostic(error) }
            progress = await uploader.progress
            failedAnalysisPhotos = await uploader.failedAnalysisPhotos
            task = nil
        }
    }

    /// Re-runs local analysis for just the photos `failedAnalysisPhotos` currently lists, without
    /// re-touching the upload phase. A no-op while a task (an upload or another retry) is already
    /// running.
    public func retryFailedAnalysis() {
        guard !hasActiveWork else { return }
        task = Task { [self] in
            await withProgress { report in await uploader.retryFailedAnalysis(report: report) }
            self.task = nil
        }
    }

    /// Returns once the running upload or analysis retry has finished.
    public func waitUntilIdle() async {
        while !Task.isCancelled {
            if let task {
                await task.waitUnlessCancelled()
            } else if let cancellationTask {
                await cancellationTask.waitUnlessCancelled()
            } else {
                return
            }
        }
    }

    /// Stops further chunks from starting; chunks already finalized stay finalized (the server has
    /// them), so calling `start(_:)` again with the same photos picks up where this left off.
    public func interrupt() {
        interruptionRequested = true
        task?.cancel()
        cancellationTask?.cancel()
    }

    public func cancel() {
        interruptionRequested = false
        guard cancellationTask == nil else { return }
        let uploading = task
        cancellationTask = Task {
            defer { cancellationTask = nil }
            do {
                try await uploader.recordCancellationIntent()
            } catch {
                uploading?.cancel()
                await uploading?.value
                reportDiagnostic(error)
                phase = .failed(error.userMessage)
                return
            }
            phase = .cancelled
            uploading?.cancel()
            await uploading?.value
            guard !Task.isCancelled else { return }
            do { try await uploader.cancelRemaining() } catch { reportDiagnostic(error) }
            progress = await uploader.progress
            importedPhotoIDs = await uploader.importedPhotoIDs
            runID = await uploader.runID
            failedUploadPhotos = await uploader.failedUploadPhotos
            phase = .cancelled
        }
    }
}
