import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto

/// `PhotoImportTransaction` never has two in-flight network calls at once (stage, commit, and
/// reconcile are each a single sequential `await`), so a FIFO queue of canned responses is enough
/// to script a whole scenario without routing by path. It also scripts a
/// transport-level failure (`URLError`), needed for the offline B3 case.
private enum PhotoImportStagerStub {
    typealias Handler = @Sendable (URLRequest) -> Result<(status: Int, data: Data), URLError>
    static let handler = Mutex<Handler?>(nil)
    static func session() -> URLSession {
        StubURLProtocol<PhotoImportStagerTests>.session { request in
            guard let handler = handler.withLock({ $0 }) else { throw URLError(.badServerResponse) }
            return .operation(request, try handler(request).get())
        }
    }
}

/// One scripted response per expected request, consumed in call order; every request's path and
/// decoded JSON body is recorded for later assertions.
private final class RequestScript: @unchecked Sendable {
    private let queue = Mutex<[Result<(status: Int, data: Data), URLError>]>([])
    let seen = Mutex<[(path: String, fields: [String: JSONValue])]>([])

    func push(status: Int, json: String) {
        queue.withLock { $0.append(.success((status, Data(json.utf8)))) }
    }

    func pushFailure(_ code: URLError.Code) {
        queue.withLock { $0.append(.failure(URLError(code))) }
    }

    var handler: PhotoImportStagerStub.Handler {
        { [self] request in
            let fields = StubNetworking.operationFields(of: request)
            seen.withLock { $0.append((request.url?.path ?? "", fields)) }
            return queue.withLock { pending in
                guard !pending.isEmpty else {
                    Issue.record("Unexpected request: \(request.url?.path ?? "")")
                    return .success((500, Data("{}".utf8)))
                }
                return pending.removeFirst()
            }
        }
    }

}

@Suite("PhotoImportTransaction recovery", .serialized)
struct PhotoImportStagerTests {
    private func makeClient() throws -> CubbyClient {
        try Fixtures.client(session: PhotoImportStagerStub.session())
    }

    /// A route whose source and target are both `.product`, so `reconcileAfterAmbiguousCommit`'s
    /// association check has a real `PhotoIngressRoute` to look up.
    private func item(
        clientID: String = "c1", duplicateChoice: PhotoImportDuplicateChoice = .automatic
    ) throws -> PhotoImportBatchItem {
        let file = try PhotoFile.materialize(
            try ImageEncoding.encode(TestImages.canvas(width: 32, height: 24, subject: false), as: .jpeg),
            filename: "\(clientID).jpg")
        let analysis = PhotoLocalAnalysis(
            id: clientID, analyzedAt: Date(timeIntervalSince1970: 0), sha256: try file.sha256(),
            capturedAt: nil, contentType: "image/jpeg", width: 32, height: 24,
            classifications: [], recognizedText: [],
            featurePrint: PhotoFeaturePrint(revision: "1", data: Data()),
            provenance: PhotoAnalysisProvenance(source: .files, filename: "\(clientID).jpg"))
        return PhotoImportBatchItem(
            clientID: clientID, file: file, analysis: analysis, routeID: "product-self",
            sourceEntity: .product, sourceID: "PRD-0001", candidateID: "PRD-0001",
            duplicateChoice: duplicateChoice)
    }

    @Test func incompletePendingReconciliationCannotAuthorizeReplay() async throws {
        let script = RequestScript()
        script.push(status: 200, json: reconcileResponse(imageID: "IMG-ONE", status: "PENDING"))
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let items = try [item(clientID: "one"), item(clientID: "two")]
        let staged = [
            "one": PhotoStagedImage(imageID: ImageCode("IMG-ONE"), reusedExisting: false),
            "two": PhotoStagedImage(imageID: ImageCode("IMG-TWO"), reusedExisting: false),
        ]
        let payload = try PhotoImportCommitPayload.freeze(items, staged: staged, deviceID: nil)
        var journal = PhotoImportCommitTransaction.Journal(payload: payload)
        journal.ambiguousClientIDs = ["one", "two"]
        let transaction = PhotoImportCommitTransaction(journal: journal, client: try makeClient())

        await #expect(
            throws: PhotoImportCommitFailure.commitOutcomeUncertain([
                ImageCode("IMG-ONE"), ImageCode("IMG-TWO"),
            ])
        ) {
            try await transaction.reconcile()
        }
        #expect(await transaction.journal.ambiguousClientIDs == ["one", "two"])
        #expect(script.seen.withLock { $0.count } == 1)
    }

    @Test func aMissingDraftInALaterChunkFailsPreflight() throws {
        let valid = try item(clientID: "first")
        let staged = PhotoStagedImage(imageID: ImageCode("IMG-FIRST"), reusedExisting: false)
        let payload = try PhotoImportCommitPayload.freeze([valid], staged: ["first": staged], deviceID: nil)
        let missing = PhotoImportCommitItem(
            clientID: "second", staged: .init(imageID: ImageCode("IMG-SECOND"), reusedExisting: false),
            routeID: "task-new", sourceEntity: nil, sourceID: nil, destination: .create(draftID: "missing"),
            reuseExisting: false, replaceConfirmed: false, analysis: valid.analysis)
        let invalid = PhotoImportCommitPayload(deviceID: nil, items: payload.items + [missing], drafts: [])
        #expect(throws: PhotoImportCommitFailure.invalidCommitPlan("missing draft:missing")) {
            try PhotoImportCommitTransaction.validate(invalid, chunkSize: 1)
        }
    }

    private func stageUploadResponse(clientID: String, imageID: String) -> String {
        stageUploadResponse([clientID: imageID])
    }

    private func stageUploadResponse(_ imageIDs: [String: String]) -> String {
        let items = imageIDs.map { clientID, imageID in
            """
            {"kind": "upload", "clientId": "\(clientID)", "imageId": "\(imageID)", \
            "uploadUrl": "https://uploads.example/x", "key": "k", "url": "https://images.example/x.jpg"}
            """
        }
        return #"{"items": [\#(items.joined(separator: ", "))]}"#
    }

    private func commitSuccessResponse(imageID: String) -> String {
        """
        {"committedPhotoIds": ["\(imageID)"], "createdDestinations": [], \
        "committedAt": "2026-01-01T00:00:00.000Z"}
        """
    }

    private func reconcileResponse(imageID: String, status: String, missing: [String] = []) -> String {
        let missingJSON = missing.map { "\"\($0)\"" }.joined(separator: ", ")
        if status.isEmpty {
            return """
                {"items": [], "missing": [\(missingJSON)]}
                """
        }
        return """
            {"items": [{"imageId": "\(imageID)", "status": "\(status)", \
            "associations": [{"entityKind": "product", "entityId": "PRD-0001", \
            "entityName": "Sample", "role": "attachment"}]}], "missing": [\(missingJSON)]}
            """
    }

    /// B1: a `.reuse` entry that survives a failed attempt must not be resent once the user
    /// switches to "keep both" — it has to re-stage as a fresh upload instead of retrying the
    /// reused (UPLOADED) id, which the server rejects forever.
    @Test func reuseThenKeepBothRestagesInsteadOfResendingTheReusedID() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }

        let transaction = PhotoImportTransaction(client: try makeClient(), put: { _, _, _, _ in })

        // First attempt: `.reuse(IMG-OLD)` seeds `stagedByClientID` before any network call; the
        // commit itself is rejected with a 4xx whose reason isn't one that triggers reconciliation,
        // so it rethrows immediately and `stagedByClientID` still holds the reused entry.
        script.push(
            status: 409, json: #"{"code": "CONFLICT", "message": "unrelated conflict"}"#)
        let reused = try item(duplicateChoice: .reuse(ImageCode("IMG-OLD")))
        await #expect(throws: CubbyAPIError.self) {
            _ = try await transaction.commit([reused])
        }

        // Second attempt: the user picked "keep both". The stale reused entry must be dropped and
        // re-staged as a new upload, not resent as `IMG-OLD`.
        script.push(status: 200, json: stageUploadResponse(clientID: "c1", imageID: "IMG-NEW"))
        script.push(status: 200, json: commitSuccessResponse(imageID: "IMG-NEW"))
        let keptBoth = try item(duplicateChoice: .keepBoth)
        let committed = try await transaction.commit([keptBoth])
        #expect(committed == ["c1"])

        let requests = script.seen.withLock { $0 }
        try #require(requests.count == 3)
        #expect(requests[1].path == "/api/operations/photoImport.stage")
        let commitImages = try #require(requests[2].fields["images"]?.arrayValue)
        try #require(commitImages.count == 1)
        #expect(commitImages[0]["imageId"]?.stringValue == "IMG-NEW")
        #expect(commitImages[0]["duplicateDecision"]?.stringValue == "keepBoth")
    }

    /// A hand-off that joined the sheet's upload and was cancelled gives its photos back at once,
    /// without stopping the upload it was only waiting for.
    @Test(.timeLimit(.minutes(1))) func cancellingAWaiterLeavesTheUploadToItsOwner() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }
        script.push(status: 200, json: stageUploadResponse(clientID: "c1", imageID: "IMG-NEW"))
        let gate = Gate()
        let session = PhotoStagingSession(
            client: try makeClient(), put: { _, _, _, _ in try await gate.pass() })
        let photo = try item()
        let staged = PhotoStagingSession.Item(
            clientID: photo.clientID, file: photo.file, analysis: photo.analysis)

        let owner = Task { try await session.stageIfNeeded([staged]) }
        await gate.arrivals()
        let waiter = Task { try await session.stageIfNeeded([staged]) }
        waiter.cancel()
        await #expect(throws: CancellationError.self) { _ = try await waiter.value }
        gate.open()
        #expect(try await owner.value["c1"]?.imageID == ImageCode("IMG-NEW"))
    }

    /// Assigning one uploaded photo must not wait for the rest of the selection.
    @Test(.timeLimit(.minutes(1))) func aWaiterGetsItsPhotoWhileOthersStillUpload() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }
        script.push(status: 200, json: stageUploadResponse(["first": "IMG-1", "slow": "IMG-2"]))
        let gate = Gate()
        let photos = try ["first", "slow"].map { try item(clientID: $0) }
        let slowURL = photos[1].file.url
        let session = PhotoStagingSession(
            client: try makeClient(),
            put: { file, _, _, _ in if file == slowURL { try await gate.pass() } })
        let staged = photos.map {
            PhotoStagingSession.Item(clientID: $0.clientID, file: $0.file, analysis: $0.analysis)
        }

        let owner = Task { try await session.stageIfNeeded(staged) }
        await gate.arrivals()
        #expect(try await session.stageIfNeeded([staged[0]])["first"]?.imageID == ImageCode("IMG-1"))
        gate.open()
        #expect(try await owner.value.count == 2)
    }

    /// B2: a definite 412 with a reconcilable reason releases the dead staged id instead of
    /// retrying it forever, and a subsequent commit re-stages a fresh upload.
    @Test func preconditionFailedWithMissingReconciliationExpiresTheStagedImage() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }

        let transaction = PhotoImportTransaction(client: try makeClient(), put: { _, _, _, _ in })
        script.push(status: 200, json: stageUploadResponse(clientID: "c1", imageID: "IMG-1"))
        script.push(
            status: 412,
            json:
                #"{"code": "PRECONDITION_FAILED", "reason": "IMAGE_PRECONDITION_FAILED", "message": "stale"}"#
        )
        script.push(status: 200, json: reconcileResponse(imageID: "IMG-1", status: "", missing: ["IMG-1"]))

        let first = try item()
        do {
            _ = try await transaction.commit([first])
            Issue.record("expected .stagedImagesExpired")
        } catch PhotoImportTransaction.Failure.stagedImagesExpired(let ids) {
            #expect(ids.map(\.rawValue) == ["IMG-1"])
        }

        // The expired entry is gone: a following commit re-stages instead of resending IMG-1.
        script.push(status: 200, json: stageUploadResponse(clientID: "c1", imageID: "IMG-2"))
        script.push(status: 200, json: commitSuccessResponse(imageID: "IMG-2"))
        let committed = try await transaction.commit([first])
        #expect(committed == ["c1"])
        let stagePaths = script.seen.withLock { $0 }.filter {
            $0.path == "/api/operations/photoImport.stage"
        }
        #expect(stagePaths.count == 2)
    }

    /// B2 negative: the same 412 reason, but reconciliation reports nothing missing — the original
    /// 412 must be rethrown verbatim, never a committed result and never a generic failure.
    @Test func preconditionFailedWithNothingMissingRethrowsTheOriginal412() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }

        let transaction = PhotoImportTransaction(client: try makeClient(), put: { _, _, _, _ in })
        script.push(status: 200, json: stageUploadResponse(clientID: "c1", imageID: "IMG-1"))
        script.push(
            status: 412,
            json:
                #"{"code": "PRECONDITION_FAILED", "reason": "IMAGE_PRECONDITION_FAILED", "message": "stale"}"#
        )
        script.push(status: 200, json: reconcileResponse(imageID: "IMG-1", status: "PENDING"))

        let first = try item()
        do {
            _ = try await transaction.commit([first])
            Issue.record("expected the original 412 to be rethrown")
        } catch let error as CubbyAPIError {
            #expect(error.status == 412)
            #expect(error.reason == "IMAGE_PRECONDITION_FAILED")
        }
    }

    /// B3: an offline commit and an offline reconcile both surface as `.commitOutcomeUncertain`
    /// (never a dead end); a later successful `reconcile()` remembers the committed ids so a
    /// following `commit()` does not re-POST.
    @Test func offlineCommitBecomesUncertainThenReconcileUnblocksWithoutRePosting() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }

        let transaction = PhotoImportTransaction(client: try makeClient(), put: { _, _, _, _ in })
        script.push(status: 200, json: stageUploadResponse(clientID: "c1", imageID: "IMG-1"))
        // The commit POST fails at the transport layer (offline); the ensuing reconcile attempt
        // also fails offline, so the ambiguous commit surfaces as `.commitOutcomeUncertain`.
        script.pushFailure(.notConnectedToInternet)
        script.pushFailure(.notConnectedToInternet)

        let first = try item()
        do {
            _ = try await transaction.commit([first])
            Issue.record("expected .commitOutcomeUncertain")
        } catch PhotoImportTransaction.Failure.commitOutcomeUncertain(let ids) {
            #expect(ids.map(\.rawValue) == ["IMG-1"])
        }

        // A later reconcile succeeds and confirms the commit went through.
        script.push(status: 200, json: reconcileResponse(imageID: "IMG-1", status: "UPLOADED"))
        let reconciled = try await transaction.reconcile([first])
        #expect(reconciled == ["c1"])

        let requestCountBeforeRetry = script.seen.withLock { $0 }.count
        let committed = try await transaction.commit([first])
        #expect(committed == ["c1"])
        // `commit(_:)` short-circuits on the already-set `committedClientIDs`: no additional POST.
        #expect(script.seen.withLock { $0 }.count == requestCountBeforeRetry)
    }

    /// 8b/8c: a `createSelf` draft has no source record — the created record's id isn't known
    /// client-side, so `sourceEntity`/`sourceID` are `nil` and the commit payload must omit
    /// `source` entirely (never send a null/placeholder reference the server would reject).
    @Test func createSelfDraftCommitsWithNoSourceField() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }

        let transaction = PhotoImportTransaction(client: try makeClient(), put: { _, _, _, _ in })
        script.push(status: 200, json: stageUploadResponse(clientID: "c1", imageID: "IMG-1"))
        script.push(status: 200, json: commitSuccessResponse(imageID: "IMG-1"))

        let file = try PhotoFile.materialize(
            try ImageEncoding.encode(TestImages.canvas(width: 32, height: 24, subject: false), as: .jpeg),
            filename: "c1.jpg")
        let analysis = PhotoLocalAnalysis(
            id: "c1", analyzedAt: Date(timeIntervalSince1970: 0), sha256: try file.sha256(),
            capturedAt: nil, contentType: "image/jpeg", width: 32, height: 24,
            classifications: [], recognizedText: [],
            featurePrint: PhotoFeaturePrint(revision: "1", data: Data()),
            provenance: PhotoAnalysisProvenance(source: .files, filename: "c1.jpg"))
        let createSelfItem = PhotoImportBatchItem(
            clientID: "c1", file: file, analysis: analysis, routeID: "task-new",
            sourceEntity: nil, sourceID: nil,
            draftID: "task-new:new:test-uuid", draftRouteID: "task-new", draftBody: [:],
            draftCapturedAt: nil)

        let committed = try await transaction.commit([createSelfItem])
        #expect(committed == ["c1"])

        let commitImages = try #require(
            script.seen.withLock { $0 }.last?.fields["images"]?.arrayValue)
        try #require(commitImages.count == 1)
        #expect(commitImages[0]["source"] == nil)
    }

    // MARK: - PR 5: library metadata + deviceId

    /// The commit request's `deviceId` comes from the transaction's own `deviceID`, not from
    /// anything per-item — set once for the whole batch.
    @Test func commitInputCarriesTheTransactionsDeviceID() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }

        let transaction = PhotoImportTransaction(
            client: try makeClient(), deviceID: "installation-abc", put: { _, _, _, _ in })
        script.push(status: 200, json: stageUploadResponse(clientID: "c1", imageID: "IMG-1"))
        script.push(status: 200, json: commitSuccessResponse(imageID: "IMG-1"))

        _ = try await transaction.commit([try item()])

        let commitFields = try #require(script.seen.withLock { $0 }.last?.fields)
        #expect(commitFields["deviceId"]?.stringValue == "installation-abc")
    }

    /// A `nil` `deviceID` (the transaction's default) omits `deviceId` from the wire body entirely
    /// rather than sending an empty string — older/CLI callers that never pass one stay unchanged.
    @Test func aNilDeviceIDOmitsTheFieldRatherThanSendingEmptyString() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }

        let transaction = PhotoImportTransaction(client: try makeClient(), put: { _, _, _, _ in })
        script.push(status: 200, json: stageUploadResponse(clientID: "c1", imageID: "IMG-1"))
        script.push(status: 200, json: commitSuccessResponse(imageID: "IMG-1"))

        _ = try await transaction.commit([try item()])

        let commitFields = try #require(script.seen.withLock { $0 }.last?.fields)
        #expect(commitFields["deviceId"] == nil)
    }

    /// The commit item's `library` sibling of `analysis` is built from `analysis.library` — never
    /// itself part of `analysis`, since the server compares `analysis` by JSON equality across
    /// every item resolving to one image (`apps/web/src/lib/photo-import-commit.service.ts`).
    @Test func libraryMetadataBecomesTheCommitItemsLibrarySibling() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }

        let transaction = PhotoImportTransaction(
            client: try makeClient(), deviceID: "installation-abc", put: { _, _, _, _ in })
        script.push(status: 200, json: stageUploadResponse(clientID: "c1", imageID: "IMG-1"))
        script.push(status: 200, json: commitSuccessResponse(imageID: "IMG-1"))

        let file = try PhotoFile.materialize(
            try ImageEncoding.encode(TestImages.canvas(width: 32, height: 24, subject: false), as: .jpeg),
            filename: "c1.jpg")
        let library = LibraryAssetMetadata(
            localIdentifier: "asset-1", cloudIdentifier: "cloud-1", sourceType: .userLibrary,
            pixelWidth: 3024, pixelHeight: 4032)
        let analysis = PhotoLocalAnalysis(
            id: "c1", analyzedAt: Date(timeIntervalSince1970: 0), sha256: try file.sha256(),
            capturedAt: nil, contentType: "image/jpeg", width: 32, height: 24,
            classifications: [], recognizedText: [],
            featurePrint: PhotoFeaturePrint(revision: "1", data: Data()),
            provenance: PhotoAnalysisProvenance(source: .files, filename: "c1.jpg"), library: library)
        let libraryItem = PhotoImportBatchItem(
            clientID: "c1", file: file, analysis: analysis, routeID: "product-self",
            sourceEntity: .product, sourceID: "PRD-0001", candidateID: "PRD-0001")
        #expect(libraryItem.analysis.library?.cloudIdentifier == "cloud-1")

        _ = try await transaction.commit([libraryItem])

        let commitImages = try #require(
            script.seen.withLock { $0 }.last?.fields["images"]?.arrayValue)
        let firstImage = try #require(commitImages.first)
        let sentAnalysis = try #require(firstImage["analysis"]?.objectValue)
        #expect(sentAnalysis["library"] == nil)
        let sentLibrary = try #require(firstImage["library"])
        #expect(sentLibrary["assetKey"]?.stringValue == "cloud-1")
        #expect(sentLibrary["cloudIdentifier"]?.stringValue == "cloud-1")
        #expect(sentLibrary["sourceType"]?.stringValue == "userLibrary")
        // `hashDistance`/`aspectGate` are never sent from the import path — only a library-scan
        // match (`LibrarySightingBuilder.recordItem`, used by `LibraryMetadataSync`) carries them.
        #expect(sentLibrary["hashDistance"] == nil)
        #expect(sentLibrary["aspectGate"] == nil)
    }

    /// No library metadata (a file/camera import, not a library asset) omits `library` entirely.
    @Test func aFileImportWithNoLibraryMetadataOmitsTheLibraryField() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }

        let transaction = PhotoImportTransaction(client: try makeClient(), put: { _, _, _, _ in })
        script.push(status: 200, json: stageUploadResponse(clientID: "c1", imageID: "IMG-1"))
        script.push(status: 200, json: commitSuccessResponse(imageID: "IMG-1"))

        _ = try await transaction.commit([try item()])

        let commitImages = try #require(
            script.seen.withLock { $0 }.last?.fields["images"]?.arrayValue)
        let firstImage = try #require(commitImages.first)
        #expect(firstImage["library"] == nil)
    }

    @Test func unattachedDestinationOmitsRouteAndSourceAndReturnsCommittedImageID() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }

        let transaction = PhotoImportTransaction(client: try makeClient(), put: { _, _, _, _ in })
        script.push(status: 200, json: stageUploadResponse(clientID: "u1", imageID: "IMG-UNAT1"))
        script.push(status: 200, json: commitSuccessResponse(imageID: "IMG-UNAT1"))

        let base = try item(clientID: "u1")
        let unattached = PhotoImportBatchItem(
            clientID: "u1",
            file: base.file,
            analysis: base.analysis
        )
        let committed = try await transaction.commit([unattached])
        #expect(committed == ["u1"])
        #expect(await transaction.committedImageIDs == ["u1": ImageCode("IMG-UNAT1")])

        let commitImages = try #require(
            script.seen.withLock { $0 }.last?.fields["images"]?.arrayValue)
        let sent = try #require(commitImages.first)
        #expect(sent["routeId"] == nil)
        #expect(sent["source"] == nil)
        #expect(sent["destination"]?["kind"]?.stringValue == "unattached")
    }
    // MARK: - Per-group commits

    /// Two groups committed one after the other through the same transaction: the second call
    /// stages and commits only its own photos and never returns or resends the first group's.
    @Test func perGroupCommitsAreIncrementalAndNeverReplayAnEarlierBatch() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }

        let transaction = PhotoImportTransaction(client: try makeClient(), put: { _, _, _, _ in })
        script.push(status: 200, json: stageUploadResponse(clientID: "a", imageID: "IMG-A"))
        script.push(status: 200, json: commitSuccessResponse(imageID: "IMG-A"))
        let first = try await transaction.commit([try item(clientID: "a")])
        #expect(first == ["a"])

        script.push(status: 200, json: stageUploadResponse(clientID: "b", imageID: "IMG-B"))
        script.push(status: 200, json: commitSuccessResponse(imageID: "IMG-B"))
        let second = try await transaction.commit([try item(clientID: "b")])
        #expect(second == ["b"])

        let requests = script.seen.withLock { $0 }
        try #require(requests.count == 4)
        let secondCommit = try #require(requests[3].fields["images"]?.arrayValue)
        #expect(secondCommit.map { $0["clientId"]?.stringValue } == ["b"])
        #expect(await transaction.committedImageIDs == ["a": ImageCode("IMG-A"), "b": ImageCode("IMG-B")])
    }

    /// Eager staging before the member picks a destination is joined by the later commit: the
    /// bytes are staged exactly once.
    @Test func eagerStagingIsReusedByTheLaterCommit() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }

        let staging = PhotoStagingSession(client: try makeClient(), put: { _, _, _, _ in })
        let transaction = PhotoImportTransaction(client: try makeClient(), staging: staging)
        let photo = try item()
        script.push(status: 200, json: stageUploadResponse(clientID: "c1", imageID: "IMG-1"))
        try await staging.stageIfNeeded([
            PhotoStagingSession.Item(clientID: "c1", file: photo.file, analysis: photo.analysis)
        ])

        script.push(status: 200, json: commitSuccessResponse(imageID: "IMG-1"))
        #expect(try await transaction.commit([photo]) == ["c1"])
        let paths = script.seen.withLock { $0 }.map(\.path)
        #expect(paths == ["/api/operations/photoImport.stage", "/api/operations/photoImport.commit"])
    }

    /// 101 photos for one new record: the first chunk creates it once, the second attaches its
    /// remaining photo to the confirmed id through the existing counterpart route — never a
    /// second create.
    @Test func aCreateDraftLargerThanOneChunkIsCreatedOnceThenAttached() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }

        let draftID = "product-new:new:synthetic"
        let analysis = try item().analysis
        let items = (0..<101).map { index in
            PhotoImportCommitItem(
                clientID: "c\(index)",
                staged: PhotoStagedImage(imageID: ImageCode("IMG-\(index)"), reusedExisting: false),
                routeID: "product-new", sourceEntity: nil, sourceID: nil,
                destination: .create(draftID: draftID),
                reuseExisting: false, replaceConfirmed: false, analysis: analysis)
        }
        let payload = PhotoImportCommitPayload(
            deviceID: nil, items: items,
            drafts: [
                PhotoImportCommitDraft(draftID: draftID, routeID: "product-new", capturedAt: nil, body: [:])
            ])
        script.push(
            status: 200,
            json: """
                {"committedPhotoIds": [], "createdDestinations": [{"draftId": "\(draftID)", \
                "routeId": "product-new", "id": "PRD-NEW1"}], "committedAt": "2026-01-01T00:00:00.000Z"}
                """)
        script.push(status: 200, json: commitSuccessResponse(imageID: "IMG-100"))

        let result = try await PhotoImportCommitTransaction(payload: payload, client: try makeClient())
            .commit()

        #expect(result.committedClientIDs.count == 101)
        #expect(result.createdDestinations == [draftID: "PRD-NEW1"])
        let commits = script.seen.withLock { $0 }
        try #require(commits.count == 2)
        #expect(commits[0].fields["images"]?.arrayValue?.count == 100)
        #expect(commits[0].fields["creates"]?.arrayValue?.count == 1)
        #expect(commits[1].fields["creates"]?.arrayValue?.isEmpty == true)
        let attached = try #require(commits[1].fields["images"]?.arrayValue?.first)
        #expect(attached["routeId"]?.stringValue == "product-self")
        #expect(attached["destination"]?["kind"]?.stringValue == "existing")
        #expect(attached["destination"]?["candidateId"]?.stringValue == "PRD-NEW1")
        #expect(attached["source"]?["id"]?.stringValue == "PRD-NEW1")
    }

    /// An ambiguous chunk is never resent: `commit()` refuses until `reconcile()` settles it.
    @Test func anAmbiguousChunkBlocksAnotherCommitUntilReconciled() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }

        let photo = try item()
        let payload = try PhotoImportCommitPayload.freeze(
            [photo], staged: ["c1": PhotoStagedImage(imageID: ImageCode("IMG-1"), reusedExisting: false)],
            deviceID: nil)
        let journals = JournalLog()
        let transaction = PhotoImportCommitTransaction(
            payload: payload, client: try makeClient(), onJournal: { journal in journals.append(journal) })
        script.pushFailure(.networkConnectionLost)
        script.pushFailure(.notConnectedToInternet)
        await #expect(throws: PhotoImportCommitFailure.commitOutcomeUncertain([ImageCode("IMG-1")])) {
            try await transaction.commit()
        }
        #expect(journals.last?.ambiguousClientIDs == ["c1"])

        let sent = script.seen.withLock { $0 }.count
        await #expect(throws: PhotoImportCommitFailure.self) { try await transaction.commit() }
        #expect(script.seen.withLock { $0 }.count == sent)

        script.push(status: 200, json: reconcileResponse(imageID: "IMG-1", status: "UPLOADED"))
        let result = try await transaction.reconcile()
        #expect(result.committedClientIDs == ["c1"])
        #expect(journals.last?.ambiguousClientIDs == nil)
    }

    // MARK: Regressions

    private func gardenItems(_ count: Int, draftID: String) throws -> [PhotoImportCommitItem] {
        let analysis = try item().analysis
        return (0..<count).map { index in
            PhotoImportCommitItem(
                clientID: "g\(index)",
                staged: PhotoStagedImage(imageID: ImageCode("IMG-G\(index)"), reusedExisting: false),
                routeID: "location-new-garden-entry", sourceEntity: .location, sourceID: "LOC-0001",
                destination: .create(draftID: draftID), reuseExisting: false, replaceConfirmed: false,
                analysis: analysis)
        }
    }

    /// The snapshot survives the on-disk queue and travels beside `analysis`, which the server
    /// compares by equality. A queued commit whose snapshot can't be read still commits.
    @Test func suggestionSnapshotSurvivesTheQueueAndTravelsBesideAnalysis() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        script.push(status: 200, json: commitSuccessResponse(imageID: "IMG-1"))
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }
        var photo = try item()
        photo.suggestionSnapshot = ImageSuggestionSnapshot(
            capturedAt: Date(timeIntervalSince1970: 0), state: .noCandidates, scope: .single,
            photoCount: 1, candidateCount: 0, candidates: [])
        let payload = try PhotoImportCommitPayload.freeze(
            [photo], staged: ["c1": PhotoStagedImage(imageID: ImageCode("IMG-1"), reusedExisting: false)],
            deviceID: nil)
        let encoded = try JSONEncoder.cubby().encode(payload)
        let restored = try JSONDecoder.cubby().decode(PhotoImportCommitPayload.self, from: encoded)
        #expect(restored == payload)

        try await PhotoImportCommitTransaction(payload: restored, client: try makeClient()).commit()
        let sent = try #require(script.seen.withLock { $0 }.first?.fields["images"]?.arrayValue?.first)
        #expect(sent["suggestionSnapshot"]?["state"]?.stringValue == "no_candidates")
        #expect(sent["analysis"]?["suggestionSnapshot"] == nil)

        let unreadable = String(decoding: encoded, as: UTF8.self)
            .replacingOccurrences(of: "\"photoCount\":1", with: "\"photoCount\":\"one\"")
        let recovered = try JSONDecoder.cubby().decode(
            PhotoImportCommitPayload.self, from: Data(unreadable.utf8))
        #expect(recovered.items.map(\.clientID) == ["c1"])
        #expect(recovered.items.first?.suggestionSnapshot == nil)

        script.push(status: 200, json: commitSuccessResponse(imageID: "IMG-1"))
        let recoveredResult = try await PhotoImportCommitTransaction(
            payload: recovered, client: try makeClient()
        )
        .commit()
        #expect(recoveredResult.committedClientIDs == ["c1"])
        let commits = script.seen.withLock { $0 }
        try #require(commits.count == 2)
        let recoveredSent = try #require(commits[1].fields["images"]?.arrayValue?.first)
        #expect(recoveredSent["imageId"]?.stringValue == "IMG-1")
        #expect(recoveredSent["suggestionSnapshot"] == nil)
    }

    /// The journal marking a chunk in flight must be on disk before the POST; a write failure
    /// stops the commit with nothing sent and nothing marked ambiguous.
    @Test func aFailedPreSendJournalWriteSendsNothing() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }
        let photo = try item()
        let payload = try PhotoImportCommitPayload.freeze(
            [photo], staged: ["c1": PhotoStagedImage(imageID: ImageCode("IMG-1"), reusedExisting: false)],
            deviceID: nil)
        struct DiskFull: Error {}
        let transaction = PhotoImportCommitTransaction(
            payload: payload, client: try makeClient(), onJournal: { _ in throw DiskFull() })

        await #expect {
            try await transaction.commit()
        } throws: { error in
            if case .journalNotPersisted = error as? PhotoImportCommitFailure { return true }
            return false
        }
        #expect(script.seen.withLock { $0 }.isEmpty)
        #expect(await transaction.journal.ambiguousClientIDs == nil)
    }

    /// Chunk boundaries keep a draft's photos together when they fit, instead of splitting it
    /// at a fixed stride and demanding a continuation route it doesn't need.
    @Test func chunkPlanningKeepsAFittingDraftInOneChunk() throws {
        let analysis = try item().analysis
        let singles = (0..<70).map { index in
            PhotoImportCommitItem(
                clientID: "u\(index)",
                staged: PhotoStagedImage(imageID: ImageCode("IMG-U\(index)"), reusedExisting: false),
                routeID: nil, sourceEntity: nil, sourceID: nil, destination: .unattached,
                reuseExisting: false, replaceConfirmed: false, analysis: analysis)
        }
        let draft = try gardenItems(40, draftID: "bed-day")
        let chunks = PhotoImportCommitTransaction.planChunks(singles + draft)
        try #require(chunks.count == 2)
        #expect(chunks[0].map(\.clientID) == singles.map(\.clientID))
        #expect(chunks[1].map(\.clientID) == draft.map(\.clientID))
        #expect(chunks.allSatisfy { $0.count <= PhotoImportLimits.maximumItemsPerRequest })

        let oversized = PhotoImportCommitTransaction.planChunks(try gardenItems(101, draftID: "bed-day"))
        #expect(oversized.map(\.count) == [100, 1])
    }

    /// A Location's new Garden entry has no `existingRelated` route; its 101-photo draft
    /// continues through the Garden entry's own route instead of being refused or mis-sent.
    @Test func anOversizedGardenEntryDraftContinuesThroughTheEntrysOwnRoute() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }
        let payload = PhotoImportCommitPayload(
            deviceID: nil, items: try gardenItems(101, draftID: "bed-day"),
            drafts: [
                PhotoImportCommitDraft(
                    draftID: "bed-day", routeID: "location-new-garden-entry", capturedAt: nil,
                    body: ["observedOn": .string("2026-06-10")])
            ])
        try PhotoImportCommitTransaction.validate(payload)
        script.push(
            status: 200,
            json: """
                {"committedPhotoIds": [], "createdDestinations": [{"draftId": "bed-day", \
                "routeId": "location-new-garden-entry", "id": "GDE-NEW1"}], \
                "committedAt": "2026-01-01T00:00:00.000Z"}
                """)
        script.push(status: 200, json: commitSuccessResponse(imageID: "IMG-G100"))

        let result = try await PhotoImportCommitTransaction(payload: payload, client: try makeClient())
            .commit()
        #expect(result.committedClientIDs.count == 101)
        let commits = script.seen.withLock { $0 }
        try #require(commits.count == 2)
        let attached = try #require(commits[1].fields["images"]?.arrayValue?.first)
        #expect(attached["routeId"]?.stringValue == "garden-entry-self")
        #expect(attached["source"]?["id"]?.stringValue == "GDE-NEW1")
        #expect(attached["destination"]?["candidateId"]?.stringValue == "GDE-NEW1")
    }

    /// Reconciling the ambiguous first chunk of a 101-photo group confirms only those 100: the
    /// journal stays incomplete (the last photo was never sent), and reconcile asks about at
    /// most 100 images.
    @Test func reconcilingOneChunkOfALargeGroupLeavesTheRestUnconfirmed() async throws {
        defer { PhotoImportStagerStub.handler.withLock { $0 = nil } }
        let script = RequestScript()
        PhotoImportStagerStub.handler.withLock { $0 = script.handler }
        let photo = try item()
        let items = (0..<101).map { index in
            PhotoImportCommitItem(
                clientID: "c\(index)",
                staged: PhotoStagedImage(imageID: ImageCode("IMG-\(index)"), reusedExisting: false),
                routeID: "product-self", sourceEntity: .product, sourceID: "PRD-0001",
                destination: .existing(candidateID: "PRD-0001"), reuseExisting: false,
                replaceConfirmed: false, analysis: photo.analysis)
        }
        var journal = PhotoImportCommitTransaction.Journal(
            payload: PhotoImportCommitPayload(deviceID: nil, items: items, drafts: []))
        journal.ambiguousClientIDs = items.prefix(100).map(\.clientID)
        let uploaded = (0..<100).map { index in
            """
            {"imageId": "IMG-\(index)", "status": "UPLOADED", "associations": [{"entityKind": "product", \
            "entityId": "PRD-0001", "entityName": "Sample", "role": "attachment"}]}
            """
        }.joined(separator: ", ")
        script.push(status: 200, json: "{\"items\": [\(uploaded)], \"missing\": []}")

        let transaction = PhotoImportCommitTransaction(journal: journal, client: try makeClient())
        let result = try await transaction.reconcile()
        #expect(result.committedClientIDs.count == 100)
        let finalJournal = await transaction.journal
        #expect(finalJournal.isComplete == false)
        #expect(
            finalJournal.payload.items.map(\.clientID).filter {
                !finalJournal.committedClientIDs.contains($0)
            } == ["c100"])
        let requests = script.seen.withLock { $0 }
        try #require(requests.count == 1)
        let asked = try #require(requests[0].fields["imageIds"]?.arrayValue)
        let askedIDs = Set(asked.compactMap(\.stringValue))
        #expect(asked.count == 100)
        #expect(askedIDs == Set((0..<100).map { "IMG-\($0)" }))
        #expect(!askedIDs.contains("IMG-100"))
    }
}

private final class JournalLog: Sendable {
    private let latest = Mutex<PhotoImportCommitTransaction.Journal?>(nil)
    func append(_ journal: PhotoImportCommitTransaction.Journal) { latest.withLock { $0 = journal } }
    var last: PhotoImportCommitTransaction.Journal? { latest.withLock { $0 } }
}
