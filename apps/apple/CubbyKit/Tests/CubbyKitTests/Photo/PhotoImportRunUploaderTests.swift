import CubbyTestSupport
import Foundation
import ImageIO
import Synchronization
import Testing
import UniformTypeIdentifiers

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto

private enum PhotoImportRunUploaderStub {
    static let handler = Mutex<StubNetworking.Handler?>(nil)
    static let cancelNextResponse = Mutex<String?>(nil)
    static func session() -> URLSession {
        StubURLProtocol<PhotoImportRunUploaderTests>.session { request in
            let cancel = cancelNextResponse.withLock { suffix in
                guard let value = suffix else { return false }
                let operationSuffix = value.replacingOccurrences(of: "/", with: ".")
                    .trimmingCharacters(in: CharacterSet(charactersIn: "."))
                guard request.url?.path.hasSuffix(operationSuffix) == true else { return false }
                suffix = nil
                return true
            }
            let answer = handler.withLock { $0 }?(request)
            guard !cancel else { throw URLError(.cancelled) }
            guard let answer else { throw URLError(.badServerResponse) }
            return .operation(request, answer)
        }
    }
}

/// Routes by path rather than a strict call-order queue: a chunking test alone issues well over a
/// hundred requests (stage/finalize chunks plus one `recordAnalysis` per photo), so scripting every
/// response individually the way `PhotoImportStagerTests`' `RequestScript` does would not scale.
/// `failNextFinalize` lets a single test still control one specific finalize outcome.
private final class RunUploaderScript: Sendable {
    struct Seen: Sendable {
        let path: String
        let fields: [String: JSONValue]
    }

    struct DeviceWorkReport: Sendable, Equatable {
        let image: String
        let state: String
        let error: String?
    }

    private let admittedBatchID = Mutex<String?>(nil)
    private let admissionOffset: Int
    init(admissionOffset: Int = 0) { self.admissionOffset = admissionOffset }

    private let seenBox = Mutex<[Seen]>([])
    private let finalizedImageIDs = Mutex<Set<String>>([])
    private let failNextFinalize = Mutex<Bool>(false)
    private let failNextCreateRun = Mutex<Bool>(false)
    private let failNextSeal = Mutex<Bool>(false)
    private let failDeviceWorkReports = Mutex<Bool>(false)

    var seen: [Seen] { seenBox.withLock { $0 } }
    func requests(matching suffix: String) -> [Seen] {
        let operationSuffix = suffix.replacingOccurrences(of: "/", with: ".")
            .trimmingCharacters(in: CharacterSet(charactersIn: "."))
        return seen.filter { $0.path.hasSuffix(operationSuffix) }
    }
    /// Number of `recordAnalysis` calls seen for one image id, keyed by the id `stage` assigned it
    /// (`"IMG-\(clientId)"` below).
    func analysisCallCount(forImageID imageID: String) -> Int {
        requests(matching: "image.recordAnalysis").count { $0.fields["id"]?.stringValue == imageID }
    }

    /// Every `run.reportDeviceWork` call seen for one image id, in request order — the state
    /// sequence `PhotoImportRunUploader` posted while processing it.
    func deviceWorkReports(forImageID imageID: String) -> [DeviceWorkReport] {
        requests(matching: "run.reportDeviceWork").compactMap { request in
            guard request.fields["image"]?.stringValue == imageID,
                let state = request.fields["state"]?.stringValue
            else { return nil }
            return DeviceWorkReport(image: imageID, state: state, error: request.fields["error"]?.stringValue)
        }
    }

    /// The next `finalize` call answers 500 instead of confirming; the call after that (a retry)
    /// reports every requested id in `alreadyFinalized` rather than `finalized`, exercising the
    /// idempotent-replay path a retry after a transport error relies on.
    func failNextFinalizeCall() { failNextFinalize.withLock { $0 = true } }
    func failNextCreateRunCall() { failNextCreateRun.withLock { $0 = true } }
    func failNextSealCall() { failNextSeal.withLock { $0 = true } }
    /// Every `run.reportDeviceWork` call answers 500 for the rest of this script's lifetime —
    /// used to prove a reporting failure never blocks or fails analysis.
    func failDeviceWorkReportsAlways() { failDeviceWorkReports.withLock { $0 = true } }

    var handler: StubNetworking.Handler {
        { [self] request in
            let fields = StubNetworking.operationFields(of: request)
            let path = request.url?.path ?? ""
            seenBox.withLock { $0.append(Seen(path: path, fields: fields)) }

            if path.hasSuffix("photoImport.createRun") {
                let shouldFail = failNextCreateRun.withLock { pending in
                    defer { pending = false }
                    return pending
                }
                if shouldFail { return (500, Data(#"{"code":"INTERNAL","message":"try again"}"#.utf8)) }
                admittedBatchID.withLock { $0 = fields["clientBatchId"]?.stringValue }
                return (200, Data(#"{"runId": "RUN-TEST"}"#.utf8))
            }
            if path.hasSuffix("photoImport.admitBatch") || path.hasSuffix("photoImport.sealBatch") {
                if path.hasSuffix("photoImport.sealBatch"),
                    failNextSeal.withLock({ pending in
                        defer { pending = false }
                        return pending
                    })
                {
                    return (500, Data(#"{"code":"INTERNAL","message":"try again"}"#.utf8))
                }
                if path.hasSuffix("photoImport.admitBatch") {
                    admittedBatchID.withLock { $0 = fields["clientBatchId"]?.stringValue }
                } else if fields["clientBatchId"]?.stringValue != admittedBatchID.withLock({ $0 }) {
                    return (400, Data(#"{"code":"VALIDATION","message":"Unknown upload batch"}"#.utf8))
                }
                return (
                    200,
                    Data(
                        #"{"runId":"RUN-TEST","clientBatchId":"00000000-0000-0000-0000-000000000001","positionOffset":\#(admissionOffset),"lifecycle":{"processor":"cubby","phase":"waiting_for_upload","plannedImageCount":1,"openBatchCount":0,"finalizedImageCount":0,"describedImageCount":0,"failedImageIds":[],"skippedImageCount":0,"proposedGroupCount":0,"committedGroupCount":0,"dispatchError":null}}"#
                            .utf8)
                )
            }
            if path.hasSuffix("photoImport.stage") {
                let items = fields["items"]?.arrayValue ?? []
                let responseItems = items.map { item -> String in
                    let clientID = item["clientId"]?.stringValue ?? ""
                    return """
                        {"kind": "upload", "clientId": "\(clientID)", "imageId": "IMG-\(clientID)", \
                        "uploadUrl": "https://uploads.example/x", "key": "k", \
                        "url": "https://images.example/x.jpg"}
                        """
                }
                return (200, Data(#"{"items": [\#(responseItems.joined(separator: ","))]}"#.utf8))
            }
            if path.hasSuffix("photoImport.finalize") {
                let ids = (fields["images"]?.arrayValue ?? []).compactMap { $0["imageId"]?.stringValue }
                let shouldFail = failNextFinalize.withLock { pending in
                    let was = pending
                    pending = false
                    return was
                }
                if shouldFail {
                    // Simulate a server-committed finalize whose response was lost in transit, so
                    // the subsequent retry reports those IDs in `alreadyFinalized`.
                    finalizedImageIDs.withLock { $0.formUnion(ids) }
                    return (500, Data(#"{"code": "INTERNAL", "message": "boom"}"#.utf8))
                }
                let (fresh, already): ([String], [String]) = finalizedImageIDs.withLock { committed in
                    var fresh: [String] = []
                    var already: [String] = []
                    for id in ids {
                        if committed.insert(id).inserted {
                            fresh.append(id)
                        } else {
                            already.append(id)
                        }
                    }
                    return (fresh, already)
                }
                let freshJSON = fresh.map { "\"\($0)\"" }.joined(separator: ", ")
                let alreadyJSON = already.map { "\"\($0)\"" }.joined(separator: ", ")
                let json =
                    #"{"finalized": [\#(freshJSON)], "alreadyFinalized": [\#(alreadyJSON)], "submissionId": "sub-1"}"#
                return (200, Data(json.utf8))
            }
            if path.hasSuffix("image.recordAnalysis") {
                return (200, Data(#"{"saved": true}"#.utf8))
            }
            if path.hasSuffix("run.reportDeviceWork") {
                if failDeviceWorkReports.withLock({ $0 }) {
                    return (500, Data(#"{"code": "INTERNAL", "message": "boom"}"#.utf8))
                }
                return (200, Data(#"{"recorded": true}"#.utf8))
            }
            return (404, Data("{}".utf8))
        }
    }

}

@Suite("PhotoImportRunUploader", .timeLimit(.minutes(1)), .serialized)
struct PhotoImportRunUploaderTests {
    private func makeClient() throws -> CubbyClient {
        try Fixtures.client(session: PhotoImportRunUploaderStub.session())
    }

    private func photo(_ id: String) throws -> PhotoImportRunPhoto {
        let file = try PhotoFile.materialize(
            try ImageEncoding.encode(TestImages.canvas(width: 8, height: 8, subject: false), as: .jpeg),
            filename: "\(id).jpg")
        return PhotoImportRunPhoto(
            id: id, file: file,
            provenance: PhotoAnalysisProvenance(source: .files, filename: "\(id).jpg"))
    }

    @Test func terminalRunJournalOutlivesTheSelectionArchive() throws {
        let files = FileManager.default
        let directory = files.temporaryDirectory.appending(path: UUID().uuidString)
        try files.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? files.removeItem(at: directory) }
        let journal = directory.appending(path: "batch.json")
        let selection = directory.appending(path: "batch.selection")
        let runFiles = journal.deletingPathExtension()
        var checkpoint = try PhotoImportRunCheckpoint.prepare(
            [photo("sample")], runID: nil, createRun: nil, clientBatchID: "batch", at: journal)
        checkpoint.cancelled = true
        try checkpoint.save(at: journal)
        try Data("selection archive".utf8).write(to: selection)

        try checkpoint.removeSettledFiles(at: journal)
        #expect(files.fileExists(atPath: journal.path))
        #expect(files.fileExists(atPath: runFiles.path))
        #expect(files.fileExists(atPath: selection.path))

        try files.removeItem(at: selection)
        try checkpoint.removeSettledFiles(at: journal)
        #expect(!files.fileExists(atPath: journal.path))
        #expect(!files.fileExists(atPath: runFiles.path))
    }

    @Test func duplicateSelectionIDsFailBeforeAnyNetworkRequest() async throws {
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let duplicate = try photo("duplicate")
        let uploader = PhotoImportRunUploader(client: try makeClient(), put: { _, _, _, _ in })
        await #expect(throws: PhotoImportRunUploader.Failure.duplicatePhotoID) {
            try await uploader.upload([duplicate, duplicate], runID: "RUN-TEST")
        }
        #expect(script.seen.isEmpty)
    }

    private func fakeAnalysis(
        for id: String, perceptualHash: PerceptualHash64? = nil, sourceFingerprint: SourceFingerprint? = nil,
        sha256: String? = nil
    ) -> PhotoLocalAnalysis {
        PhotoLocalAnalysisFixture.make(
            id: id, sha256: sha256, width: 8, height: 8,
            perceptualHash: perceptualHash, sourceFingerprint: sourceFingerprint)
    }

    @Test func stagesCrossFormatHashesWithoutReusingDifferentBytes() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        let image = TestImages.canvas(width: 256, height: 192, subject: true)
        let heicBytes = NSMutableData()
        let destination = try #require(
            CGImageDestinationCreateWithData(heicBytes, UTType.heic.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(destination, image, nil)
        try #require(CGImageDestinationFinalize(destination))
        let date = Date(timeIntervalSince1970: 1)
        let heic = try PhotoFile.materialize(heicBytes as Data, filename: "original.heic", capturedAt: date)
        let jpeg = try PhotoFile.materialize(
            ImageEncoding.encode(image, as: .jpeg), filename: "export.jpg", capturedAt: date)
        let unrelated = try PhotoFile.materialize(
            ImageEncoding.encode(TestImages.canvas(width: 256, height: 192, subject: false), as: .jpeg),
            filename: "unrelated.jpg", capturedAt: date)
        let cachedHash = try PerceptualHash64.compute(fileURL: unrelated.url)
        let fingerprint = SourceFingerprint(hash: cachedHash, aspectRatio: unrelated.aspectRatio)
        let photos = [
            PhotoImportRunPhoto(
                id: "original", file: heic, provenance: .init(source: .files, filename: heic.filename)),
            PhotoImportRunPhoto(
                id: "export", file: jpeg, provenance: .init(source: .files, filename: jpeg.filename)),
            PhotoImportRunPhoto(
                id: "unrelated", file: unrelated,
                provenance: .init(source: .files, filename: unrelated.filename),
                analysis: fakeAnalysis(
                    for: "unrelated", perceptualHash: cachedHash, sourceFingerprint: fingerprint,
                    sha256: try unrelated.sha256())),
        ]
        let uploader = PhotoImportRunUploader(client: try makeClient(), put: { _, _, _, _ in })
        _ = try await uploader.upload(photos, runID: "RUN-TEST", performLocalAnalysis: false)

        let request = try #require(script.requests(matching: "/photoImport/stage").first)
        let items = try #require(request.fields["items"]?.arrayValue)
        #expect(items.map { $0["contentType"]?.stringValue } == ["image/heic", "image/jpeg", "image/jpeg"])
        #expect(Set(items.compactMap { $0["sha256"]?.stringValue }).count == 3)
        let hashes = try items.map { try PerceptualHash64(hex: #require($0["perceptualHash"]?.stringValue)) }
        try #require(hashes.count == 3)
        #expect(hashes[2] == cachedHash)
        #expect(items[2]["sourceFingerprint"]?["hash"]?.stringValue == fingerprint.hash.hex)
        let existingID = ImageCode("IMG-ORIGINAL")
        let index = HashIndex(entries: [
            ImageHashEntry(id: existingID, perceptualHash: hashes[0], width: heic.width, height: heic.height)
        ])
        #expect(
            index.candidates(for: HashQuery(perceptualHash: hashes[1], aspectRatio: jpeg.aspectRatio)).map(
                \.id) == [
                    existingID
                ])
        #expect(
            index.candidates(for: HashQuery(perceptualHash: hashes[2], aspectRatio: unrelated.aspectRatio))
                .isEmpty)
        #expect(await uploader.importedPhotoIDs == ["original", "export", "unrelated"])
        #expect(
            script.requests(matching: "/photoImport/finalize").first?.fields["images"]?.arrayValue?.count == 3
        )
    }

    @Test func transportFailureCodeOmitsResponseAndURL() throws {
        let url = try #require(URL(string: "https://uploads.example/private-photo?token=private"))
        let transportError = URLError(.timedOut, userInfo: [NSURLErrorFailingURLErrorKey: url])
        let apiError = CubbyAPIError(
            status: 403, operationID: "presigned.put",
            detail: .init(code: "FORBIDDEN", message: url.absoluteString))
        #expect(PhotoImportRunUploader.failureCode(transportError) == "URL error -1001")
        #expect(PhotoImportRunUploader.failureCode(apiError) == "HTTP 403")
        #expect(PhotoImportRunUploader.failureCode(CancellationError()) == "cancelled")
    }

    /// A 25-photo chunk must expose each completed PUT while the next PUT is blocked;
    /// finalized count stays zero until the server confirms the chunk.
    @Test func twentyFivePhotosReportTransfersBeforeFinalize() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        let gate = Gate()
        let calls = Mutex<Int>(0)
        let uploader = PhotoImportRunUploader(
            client: try makeClient(), maximumConcurrentUploads: 1,
            put: { _, _, _, _ in
                let count = calls.withLock {
                    $0 += 1; return $0
                }
                if count == 2 { try await gate.pass() }
            })
        let photos = try (0..<25).map { try photo("photo-\($0)") }
        let task = Task {
            try await uploader.upload(photos, runID: "RUN-TEST", performLocalAnalysis: false)
        }
        await gate.arrivals()
        let progress = await uploader.progress
        #expect(progress.transferred == 1)
        #expect(progress.uploaded == 0)
        #expect(script.requests(matching: "/photoImport/finalize").isEmpty)
        gate.open()
        _ = try await task.value
        #expect(await uploader.progress.transferred == 25)
        #expect(await uploader.progress.uploaded == 25)
    }

    /// Termination after PUT but before finalize must recover the same staged image without
    /// another PUT. Explicit cancellation must remove the journal from automatic recovery.
    @Test func durableRecoveryRetainsTransferredPhotosAndCancellation() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        script.failNextFinalizeCall()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let checkpoint = directory.appendingPathComponent("import.json")
        let puts = Mutex<Int>(0)
        let put: PresignedUpload.FilePut = { _, _, _, _ in puts.withLock { $0 += 1 } }
        let first = PhotoImportRunUploader(client: try makeClient(), checkpointURL: checkpoint, put: put)
        await #expect(throws: CubbyAPIError.self) {
            _ = try await first.upload(
                [try photo("recovery")], runID: "RUN-TEST", performLocalAnalysis: false)
        }
        #expect(script.requests(matching: "/photoImport/finalize").count == 1)
        let second = PhotoImportRunUploader(
            client: try makeClient(), checkpointURL: checkpoint, put: put,
            analyze: { input in fakeAnalysis(for: input.id) })
        #expect(try await second.recover() == "RUN-TEST")
        #expect(puts.withLock { $0 } == 1)
        try await second.cancelRemaining()
        #expect(try PhotoImportRunCheckpoint.pending(in: directory).isEmpty)
    }

    @Test func recoverySealsBatchAfterAllFailedPhotosWereExcluded() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let checkpoint = directory.appendingPathComponent("import.json")
        let uploader = PhotoImportRunUploader(
            client: try makeClient(), checkpointURL: checkpoint,
            put: { _, _, _, _ in throw URLError(.timedOut) }
        )
        await #expect(throws: PhotoImportRunUploader.Failure.self) {
            _ = try await uploader.upload(
                [try photo("excluded")], runID: "RUN-TEST", performLocalAnalysis: false)
        }
        script.failNextSealCall()
        await #expect(throws: CubbyAPIError.self) { try await uploader.continueWithoutFailedUploads() }
        let pending = try PhotoImportRunCheckpoint.pending(in: directory)
        let paths = pending.map { $0.resolvingSymlinksInPath().path }
        #expect(paths == [checkpoint.resolvingSymlinksInPath().path])

        let recovered = PhotoImportRunUploader(client: try makeClient(), checkpointURL: checkpoint)
        #expect(try await recovered.recover() == "RUN-TEST")
        #expect(await recovered.progress.excluded == 1)
        #expect(script.requests(matching: "/photoImport/stage").count == 1)
        #expect(script.requests(matching: "/photoImport/finalize").isEmpty)
        #expect(script.requests(matching: "/photoImport/sealBatch").count == 2)
        #expect(try PhotoImportRunCheckpoint.pending(in: directory).isEmpty)
    }

    /// Unfavorable conditions block all new work until the gate is released. Cancelling the
    /// wait interrupts immediately without starting an upload or silently overriding policy.
    @Test func conditionWaitIsCancellableWithoutUploading() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        let gate = Gate()
        let puts = Mutex<Int>(0)
        let uploader = PhotoImportRunUploader(
            client: try makeClient(), waitForConditions: { _ in try await gate.pass() },
            waitingReason: { "Waiting for Wi-Fi" },
            put: { _, _, _, _ in puts.withLock { $0 += 1 } })
        let photos = [try photo("waiting")]
        let task = Task { try await uploader.upload(photos, runID: "RUN-TEST", performLocalAnalysis: false) }
        await gate.arrivals()
        #expect(await uploader.progress.waitingReason == "Waiting for Wi-Fi")
        #expect(puts.withLock { $0 } == 0)
        task.cancel()
        await #expect(throws: CancellationError.self) { _ = try await task.value }
        #expect(script.requests(matching: "/photoImport/stage").isEmpty)
    }

    /// One failed transfer must not abandon successful photos in its chunk. Retrying the
    /// failed photo stages only that photo and preserves the original positions.
    @Test func individualRetryKeepsSuccessfulPhotosImported() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        let failedPhoto = try photo("bad")
        let failedURL = failedPhoto.file.url
        let fail = Mutex<Bool>(true)
        let puts = Mutex<Int>(0)
        let uploader = PhotoImportRunUploader(
            client: try makeClient(),
            put: { file, _, _, _ in
                puts.withLock { $0 += 1 }
                if file == failedURL,
                    fail.withLock({ pending in
                        let previous = pending
                        pending = false
                        return previous
                    })
                {
                    throw URLError(.networkConnectionLost)
                }
            }, analyze: { input in fakeAnalysis(for: input.id) })
        let photos = try [failedPhoto] + (0..<104).map { try photo("good-\($0)") }
        await #expect(throws: PhotoImportRunUploader.Failure.self) {
            _ = try await uploader.upload(photos, runID: "RUN-TEST", performLocalAnalysis: false)
        }
        #expect(await uploader.progress.uploaded == 99)
        #expect(await uploader.failedUploadPhotos.map(\.id) == ["bad"])
        try await uploader.retryPhoto("bad")
        #expect(await uploader.progress.uploaded == 105)
        #expect(puts.withLock { $0 } == 106)
        let staged = script.requests(matching: "/photoImport/stage")
        try #require(staged.count == 2)
        #expect(staged[1].fields["items"]?.arrayValue?.count == 5)
        let finalized = script.requests(matching: "/photoImport/finalize")
        try #require(finalized.count == 3)
        let retried = try #require(finalized[1].fields["images"]?.arrayValue?.first)
        #expect(retried["imageId"]?.stringValue == "IMG-bad")
        #expect(retried["position"]?.doubleValue == 0)
    }

    /// Excluding a failed first-chunk photo must still upload untouched later chunks.
    @Test func excludingFailureUploadsUntouchedLaterChunks() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        let failedPhoto = try photo("bad")
        let failedURL = failedPhoto.file.url
        let uploader = PhotoImportRunUploader(
            client: try makeClient(),
            put: { file, _, _, _ in
                if file == failedURL { throw URLError(.networkConnectionLost) }
            }, analyze: { input in fakeAnalysis(for: input.id) })
        let photos = try [failedPhoto] + (0..<104).map { try photo("later-\($0)") }
        await #expect(throws: PhotoImportRunUploader.Failure.self) {
            _ = try await uploader.upload(photos, runID: "RUN-TEST", performLocalAnalysis: false)
        }
        #expect(await uploader.progress.uploaded == 99)
        try await uploader.continueWithoutFailedUploads()
        #expect(await uploader.progress.uploaded == 104)
        #expect(await uploader.progress.remaining == 0)
        #expect(await uploader.progress.excluded == 1)
        #expect(script.requests(matching: "/photoImport/sealBatch").count == 1)
    }

    /// One missing journal-owned original must leave other originals importable and the
    /// missing photo explicitly retryable/excludable rather than failing the whole chunk.
    @Test func missingOriginalFailsOnlyItsPhoto() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        let missing = try photo("missing")
        try FileManager.default.removeItem(at: missing.file.url)
        let uploader = PhotoImportRunUploader(
            client: try makeClient(), put: { _, _, _, _ in },
            analyze: { input in fakeAnalysis(for: input.id) })
        await #expect(throws: PhotoImportRunUploader.Failure.self) {
            _ = try await uploader.upload(
                [missing, try photo("present")], runID: "RUN-TEST", performLocalAnalysis: false)
        }
        #expect(await uploader.progress.uploaded == 1)
        #expect(await uploader.failedUploadPhotos.map(\.id) == ["missing"])
        try await uploader.continueWithoutFailedUploads()
        #expect(await uploader.progress.remaining == 0)
        #expect(await uploader.progress.excluded == 1)
    }

    /// Recovery renews only a proven expired AWS presign after consuming the background
    /// result. A 403 on a still-valid URL remains attention, never an unconditional replay.
    @Test(arguments: [true, false]) func recoveryRenewsOnlyExpiredPresigns(expired: Bool) async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let checkpoint = directory.appendingPathComponent("import.json")
        let first = PhotoImportRunUploader(
            client: try makeClient(), checkpointURL: checkpoint,
            put: { file, _, _, _ in
                if file.lastPathComponent == "0" { throw CancellationError() }
            })
        await #expect(throws: PhotoImportRunUploader.Failure.self) {
            _ = try await first.upload(
                [try photo("pending"), try photo("confirmed")], runID: "RUN-TEST", performLocalAnalysis: false
            )
        }
        var journal = try JSONDecoder().decode(
            PhotoImportRunCheckpoint.self, from: Data(contentsOf: checkpoint))
        journal.pending["pending"]?.url = try #require(
            URL(
                string:
                    "https://uploads.example/api/uploads?token=test&exp=\(expired ? "946684800" : "4102444800")"
            ))
        try journal.save(at: checkpoint)
        let renewed = PhotoImportRunUploader(
            client: try makeClient(), checkpointURL: checkpoint,
            put: { _, url, _, _ in
                if url.query != nil {
                    throw CubbyAPIError(status: 403, operationID: "presigned.put", detail: nil)
                }
            }, analyze: { input in fakeAnalysis(for: input.id) })
        if expired {
            #expect(try await renewed.recover() == "RUN-TEST")
            #expect(await renewed.progress.uploaded == 2)
            #expect(script.requests(matching: "/photoImport/stage").count == 2)
        } else {
            await #expect(throws: PhotoImportRunUploader.Failure.self) { _ = try await renewed.recover() }
            #expect(await renewed.progress.uploaded == 1)
            #expect(script.requests(matching: "/photoImport/stage").count == 1)
        }
    }

    /// Cancellation after the server admitted a batch but its response was lost must
    /// replay the durable intent and seal before deleting the journal.
    @Test(arguments: [true, false]) func cancellationSettlesAmbiguousAdmission(newRun: Bool) async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        PhotoImportRunUploaderStub.cancelNextResponse.withLock {
            $0 = newRun ? "/photoImport/createRun" : "/photoImport/admitBatch"
        }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let checkpoint = directory.appendingPathComponent("import.json")
        let uploader = PhotoImportRunUploader(
            client: try makeClient(), checkpointURL: checkpoint, put: { _, _, _, _ in })
        let create = PhotoImportCreateRunInput(
            processor: .cubby, clientBatchId: UUID().uuidString, imageCount: 1)
        await #expect {
            _ = try await uploader.upload(
                [try photo("admission")], runID: newRun ? nil : "RUN-TEST", createRun: newRun ? create : nil)
        } throws: { error in
            error is CancellationError || (error as? URLError)?.code == .cancelled
        }
        try await uploader.recordCancellationIntent()
        let state = try JSONDecoder().decode(
            PhotoImportRunCheckpoint.self, from: Data(contentsOf: checkpoint))
        #expect(state.needsCancellationSettlement)
        let recovered = PhotoImportRunUploader(
            client: try makeClient(), checkpointURL: checkpoint, put: { _, _, _, _ in })
        try await recovered.settleCancellation()
        #expect(script.requests(matching: "/photoImport/sealBatch").count == 1)
        #expect(!FileManager.default.fileExists(atPath: checkpoint.path))
        #expect(
            script.requests(matching: newRun ? "/photoImport/createRun" : "/photoImport/admitBatch").count
                == 2)
    }

    /// Done may wait on cancellation settlement: a completed transfer is finalized and
    /// reflected in confirmed selection IDs, while the blocked remaining transfer is excluded.
    @Test @MainActor func cancellationWaitsForSettlementAndRefreshesConfirmedIDs() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let checkpoint = directory.appendingPathComponent("import.json")
        let gate = Gate()
        let puts = Mutex<Int>(0)
        let session = PhotoImportRunSession(
            uploader: PhotoImportRunUploader(
                client: try makeClient(), checkpointURL: checkpoint, maximumConcurrentUploads: 1,
                put: { _, _, _, _ in
                    let next = puts.withLock {
                        $0 += 1; return $0
                    }
                    if next == 2 { try await gate.pass() }
                }))
        session.start([try photo("confirmed"), try photo("remaining")], runID: "RUN-TEST")
        await gate.arrivals()
        await observe { session.progress.transferred == 1 }
        session.cancel()
        #expect(session.hasActiveWork)
        await session.waitUntilIdle()
        #expect(session.phase == .cancelled)
        #expect(session.importedPhotoIDs == ["confirmed"])
        #expect(session.progress.uploaded == 1)
        #expect(session.progress.excluded == 1)
        #expect(script.requests(matching: "/photoImport/sealBatch").count == 1)
        #expect(!FileManager.default.fileExists(atPath: checkpoint.path))
    }

    /// A reason transition while work stays suspended must reach progress immediately;
    /// it cannot keep claiming that the network is unavailable after the network recovers.
    @Test func waitingReasonChangesWhileConditionsRemainBlocked() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        let gate = Gate()
        let uploader = PhotoImportRunUploader(
            client: try makeClient(),
            waitForConditions: { changed in
                await changed("Waiting for Low Power Mode to turn off")
                try await gate.pass()
            }, waitingReason: { "Waiting for unmetered Wi-Fi or Ethernet" }, put: { _, _, _, _ in })
        let task = Task {
            try await uploader.upload([try photo("waiting")], runID: "RUN-TEST", performLocalAnalysis: false)
        }
        await gate.arrivals()
        #expect(await uploader.progress.waitingReason == "Waiting for Low Power Mode to turn off")
        #expect(script.requests(matching: "/photoImport/stage").isEmpty)
        task.cancel()
        await #expect(throws: CancellationError.self) { _ = try await task.value }
    }

    /// Capture facts must travel in finalize, before optional Vision analysis, including a
    /// recovery after the finalize response fails.
    @Test func libraryCaptureFactsSurviveDurableFinalizeRetry() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        script.failNextFinalizeCall()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        let original = try photo("metadata")
        let capturedAt = Date(timeIntervalSince1970: 1_700_000_000)
        let metadata = LibraryAssetMetadata(
            localIdentifier: "synthetic-asset", creationDate: capturedAt,
            location: .init(latitude: 10, longitude: 20), sourceType: .userLibrary,
            pixelWidth: 8, pixelHeight: 8, captureTimeZoneOffsetMinutes: -420)
        let library = LibrarySightingBuilder.reportFields(
            for: metadata, installationID: "synthetic-installation", observedAt: capturedAt)
        let selected = PhotoImportRunPhoto(
            id: original.id, file: original.file,
            provenance: original.provenance, library: library)
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let checkpoint = directory.appendingPathComponent("import.json")
        let first = PhotoImportRunUploader(
            client: try makeClient(), checkpointURL: checkpoint, put: { _, _, _, _ in })
        await #expect(throws: CubbyAPIError.self) {
            _ = try await first.upload([selected], runID: "RUN-TEST", performLocalAnalysis: false)
        }
        let second = PhotoImportRunUploader(
            client: try makeClient(), checkpointURL: checkpoint,
            put: { _, _, _, _ in }, analyze: { input in fakeAnalysis(for: input.id) })
        _ = try await second.recover()
        let finalizeRequests = script.requests(matching: "/photoImport/finalize")
        try #require(finalizeRequests.count == 2)
        for finalized in finalizeRequests {
            let facts = try #require(finalized.fields["images"]?.arrayValue?.first?["library"])
            #expect(facts["capturedAt"]?.stringValue != nil)
            #expect(facts["capturedAtOffsetMinutes"]?.doubleValue == -420)
            #expect(facts["location"]?["lat"]?.doubleValue == 10)
            #expect(facts["location"]?["lng"]?.doubleValue == 20)
        }
    }

    @Test func appendAdmissionOffsetSurvivesRecovery() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript(admissionOffset: 40)
        script.failNextFinalizeCall()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let checkpoint = directory.appendingPathComponent("import.json")
        let photos = try [photo("first"), photo("second")]
        let first = PhotoImportRunUploader(
            client: try makeClient(), checkpointURL: checkpoint, put: { _, _, _, _ in })
        await #expect(throws: CubbyAPIError.self) {
            _ = try await first.upload(photos, runID: "RUN-TEST", performLocalAnalysis: false)
        }
        let restored = PhotoImportRunUploader(
            client: try makeClient(), checkpointURL: checkpoint,
            put: { _, _, _, _ in }, analyze: { input in fakeAnalysis(for: input.id) })
        _ = try await restored.recover()
        let positions = script.requests(matching: "/photoImport/finalize").flatMap {
            ($0.fields["images"]?.arrayValue ?? []).compactMap { $0["position"]?.doubleValue }
        }
        #expect(positions == [40, 41, 40, 41])
        #expect(script.requests(matching: "/photoImport/admitBatch").count == 1)
    }

    /// The headless path has no journal URL; creating and sealing must still use the same
    /// durable batch identity supplied by the caller.
    @Test func newRunUsesSameBatchIdentityWithoutCheckpoint() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        let batchID = UUID().uuidString
        let uploader = PhotoImportRunUploader(
            client: try makeClient(), put: { _, _, _, _ in },
            analyze: { input in fakeAnalysis(for: input.id) })
        _ = try await uploader.upload(
            [try photo("headless")],
            createRun: .init(processor: .cubby, clientBatchId: batchID, imageCount: 1),
            performLocalAnalysis: false)
        let seal = try #require(script.requests(matching: "/photoImport/sealBatch").first)
        #expect(seal.fields["clientBatchId"]?.stringValue == batchID)
        #expect(script.requests(matching: "/photoImport/admitBatch").isEmpty)
    }

    @Test @MainActor func sessionRetryRetainsNewRunDetailsAfterCreationFails() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        script.failNextCreateRunCall()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        let photos = try [photo("retry")]
        let session = PhotoImportRunSession(
            uploader: PhotoImportRunUploader(
                client: try makeClient(), put: { _, _, _, _ in },
                analyze: { input in fakeAnalysis(for: input.id) }))

        session.start(
            photos,
            createRun: PhotoImportCreateRunInput(
                defaults: .init(stockIntent: .receive, locationId: LocationCode("LOC-2345")),
                processor: .cubby, clientBatchId: UUID().uuidString, imageCount: photos.count))
        #expect(session.progress.total == 1)
        await session.waitUntilIdle()
        #expect(session.canRetry)

        session.start(photos)
        await session.waitUntilIdle()
        #expect(session.phase == .complete)
        #expect(session.runID == "RUN-TEST")
        let creates = script.requests(matching: "/photoImport/createRun")
        #expect(creates.count == 2)
        #expect(creates.allSatisfy { $0.fields["defaults"]?["stockIntent"]?.stringValue == "receive" })
        #expect(creates.allSatisfy { $0.fields["defaults"]?["locationId"]?.stringValue == "LOC-2345" })
    }

    @Test @MainActor func sessionCanFinishUploadingWhileAnalysisContinues() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        let gate = Gate()
        let session = PhotoImportRunSession(
            uploader: PhotoImportRunUploader(
                client: try makeClient(), put: { _, _, _, _ in },
                analyze: { input in
                    await gate.hold()
                    return fakeAnalysis(for: input.id)
                }))

        session.start([try photo("slow-analysis")], runID: "RUN-TEST")
        await gate.arrivals(1)
        await observe { session.phase == .complete }
        #expect(session.runID == "RUN-TEST")
        #expect(session.progress.uploaded == 1)
        #expect(session.progress.analyzed == 0)
        #expect(script.analysisCallCount(forImageID: "IMG-slow-analysis") == 0)

        gate.open()
        await session.waitUntilIdle()
        #expect(script.analysisCallCount(forImageID: "IMG-slow-analysis") == 1)
    }

    /// The server caps `finalize` at 100 images per call; the uploader must chunk the ordered
    /// selection accordingly while keeping each photo's `position` its index in the *original*
    /// selection, not an index reset per chunk.
    @Test func chunksBy100PreservingGlobalPositions() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }

        let photos = try (0..<130).map { try photo("p\($0)") }
        let uploader = PhotoImportRunUploader(
            client: try makeClient(), put: { _, _, _, _ in },
            analyze: { input in fakeAnalysis(for: input.id) })

        let runID = try await uploader.upload(photos, runID: "RUN-TEST")
        #expect(runID == "RUN-TEST")

        let stageRequests = script.requests(matching: "/photoImport/stage")
        let finalizeRequests = script.requests(matching: "/photoImport/finalize")
        #expect(stageRequests.count == 2)
        try #require(finalizeRequests.count == 2)
        #expect(finalizeRequests[0].fields["images"]?.arrayValue?.count == 100)
        #expect(finalizeRequests[1].fields["images"]?.arrayValue?.count == 30)

        let allImages = finalizeRequests.flatMap { $0.fields["images"]?.arrayValue ?? [] }
        #expect(allImages.count == 130)
        let imagePositions = allImages.compactMap { image -> (String, Int)? in
            guard let id = image["imageId"]?.stringValue,
                let position = image["position"]?.doubleValue.map(Int.init)
            else { return nil }
            return (id, position)
        }
        #expect(imagePositions.count == 130)
        let positionsByID = Dictionary(imagePositions, uniquingKeysWith: { first, _ in first })
        let expectedPositions = Dictionary(uniqueKeysWithValues: (0..<130).map { ("IMG-p\($0)", $0) })
        #expect(positionsByID == expectedPositions)

        let finalProgress = await uploader.progress
        #expect(finalProgress.uploaded == 130)
    }

    /// `finalize` is idempotent server-side: a retry after a transport error must not re-stage or
    /// re-PUT bytes for photos that already staged, and the retry's finalize response reporting
    /// the ids in `alreadyFinalized` (rather than `finalized`) still counts as success.
    @Test func retryAfterFinalizeFailureSucceedsViaAlreadyFinalizedReplay() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        script.failNextFinalizeCall()

        let photos = try [photo("a"), photo("b")]
        let putsByFile = Mutex<[URL: Int]>([:])
        let uploader = PhotoImportRunUploader(
            client: try makeClient(),
            put: { file, _, _, _ in putsByFile.withLock { $0[file, default: 0] += 1 } },
            analyze: { input in fakeAnalysis(for: input.id) })

        await #expect(throws: CubbyAPIError.self) {
            _ = try await uploader.upload(photos, runID: "RUN-TEST")
        }
        // Staged once; the failed finalize must not have discarded the staged upload state.
        #expect(script.requests(matching: "/photoImport/stage").count == 1)
        #expect(script.requests(matching: "/photoImport/finalize").count == 1)
        let expectedPuts = Dictionary(uniqueKeysWithValues: photos.map { ($0.file.url, 1) })
        #expect(putsByFile.withLock { $0 } == expectedPuts)
        var progress = await uploader.progress
        #expect(progress.uploaded == 0)
        #expect(progress.failedIDs == ["a", "b"])

        // Retry: same photos, no re-stage or repeat PUTs, the second finalize call succeeds via
        // the replay path.
        let runID = try await uploader.upload(photos, runID: "RUN-TEST")
        #expect(runID == "RUN-TEST")
        #expect(script.requests(matching: "/photoImport/stage").count == 1)
        #expect(script.requests(matching: "/photoImport/finalize").count == 2)
        #expect(putsByFile.withLock { $0 } == expectedPuts)
        progress = await uploader.progress
        #expect(progress.uploaded == 2)
        #expect(progress.failedIDs.isEmpty)
    }

    /// Background analysis posts each image's result exactly once, and a repeat `upload(_:)` call
    /// for photos already analyzed (a resumed session, or a caller re-driving the same batch) must
    /// not post it again.
    @Test func analysisIsPostedOncePerImage() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }

        let photos = try [photo("x"), photo("y"), photo("z")]
        let counter = Mutex<Int>(0)
        let uploader = PhotoImportRunUploader(
            client: try makeClient(), put: { _, _, _, _ in },
            analyze: { input in
                counter.withLock { $0 += 1 }
                return fakeAnalysis(for: input.id)
            })

        _ = try await uploader.upload(photos, runID: "RUN-TEST")
        #expect(counter.withLock { $0 } == 3)
        for id in ["x", "y", "z"] {
            #expect(script.analysisCallCount(forImageID: "IMG-\(id)") == 1)
        }

        // Re-driving the same batch (e.g. a UI retry after the run otherwise completed) must not
        // re-analyze or re-post photos already recorded.
        _ = try await uploader.upload(photos, runID: "RUN-TEST")
        #expect(counter.withLock { $0 } == 3)
        for id in ["x", "y", "z"] {
            #expect(script.analysisCallCount(forImageID: "IMG-\(id)") == 1)
        }
    }

    /// A successfully analyzed photo reports `queued` (entering the analysis queue) then `running`
    /// (`analyzeOne` starting) and never `completed` — the server already marks that target
    /// completed when `recordImageAnalysis` succeeds, so the device-side report would be redundant.
    @Test func reportsQueuedThenRunningForSuccessfulAnalysis() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }

        let uploader = PhotoImportRunUploader(
            client: try makeClient(), put: { _, _, _, _ in },
            analyze: { input in fakeAnalysis(for: input.id) })

        _ = try await uploader.upload([try photo("ok")], runID: "RUN-TEST")
        // Reports are fire-and-forget; the upload returns before they land.
        await uploader.reportsSettled()

        let reports = script.deviceWorkReports(forImageID: "IMG-ok")
        #expect(reports.map(\.state) == ["queued", "running"])
        #expect(reports.allSatisfy { $0.error == nil })
    }

    /// A photo whose local analysis throws reports `queued`, `running`, then `failed` with a
    /// short, non-empty error description — and the failure is recorded locally (`progress`)
    /// without the uploader itself throwing, matching `analyzeOne`'s best-effort catch.
    @Test func reportsFailedWithErrorDescriptionWhenAnalysisThrows() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }
        enum TestFailure: Error { case boom }

        let uploader = PhotoImportRunUploader(
            client: try makeClient(), put: { _, _, _, _ in },
            analyze: { _ in throw TestFailure.boom })

        let runID = try await uploader.upload([try photo("bad")], runID: "RUN-TEST")
        #expect(runID == "RUN-TEST")
        await uploader.reportsSettled()

        let reports = script.deviceWorkReports(forImageID: "IMG-bad")
        #expect(reports.map(\.state) == ["queued", "running", "failed"])
        let failureError = try #require(reports.last?.error)
        #expect((1..<200).contains(failureError.count))

        let progress = await uploader.progress
        #expect(progress.failedIDs == ["bad"])
        #expect(progress.analyzed == 0)
    }

    /// A `reportDeviceWork` call that itself fails (transport error or non-2xx) must never abort
    /// or fail the analysis it is reporting on: this is the "best-effort, never blocks the
    /// pipeline" contract, exercised by making every device-work report 500 and confirming
    /// analysis still completes and posts the real result.
    @Test func deviceWorkReportFailureDoesNotBreakAnalysis() async throws {
        defer { PhotoImportRunUploaderStub.handler.withLock { $0 = nil } }
        let script = RunUploaderScript()
        script.failDeviceWorkReportsAlways()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }

        let uploader = PhotoImportRunUploader(
            client: try makeClient(), put: { _, _, _, _ in },
            analyze: { input in fakeAnalysis(for: input.id) })

        let runID = try await uploader.upload([try photo("resilient")], runID: "RUN-TEST")
        #expect(runID == "RUN-TEST")
        await uploader.reportsSettled()

        let progress = await uploader.progress
        #expect(progress.analyzed == 1)
        #expect(progress.failedIDs.isEmpty)
        #expect(script.analysisCallCount(forImageID: "IMG-resilient") == 1)
        #expect(
            script.deviceWorkReports(forImageID: "IMG-resilient").map(\.state) == ["queued", "running"])
    }

    @Test func chunkedHandlesNonPositiveSizesWithoutTrapping() {
        #expect([1, 2, 3].chunked(into: 0).isEmpty)
        #expect([1, 2, 3].chunked(into: -2).isEmpty)
    }

    @Test @MainActor func retryAndContinueCancellationDoesNotReportFailureDiagnostic() async throws {
        defer {
            PhotoImportRunUploaderStub.handler.withLock { $0 = nil }
            PhotoImportRunUploaderStub.cancelNextResponse.withLock { $0 = nil }
        }
        enum SyntheticPutFailure: Error { case failOnce }
        let script = RunUploaderScript()
        PhotoImportRunUploaderStub.handler.withLock { $0 = script.handler }

        let attempts = Mutex(0)
        let retryGate = Gate()
        defer { retryGate.open() }
        let diagnostics = Mutex(0)
        let uploader = PhotoImportRunUploader(
            client: try makeClient(),
            put: { _, _, _, _ in
                let call = attempts.withLock { count -> Int in
                    count += 1
                    return count
                }
                if call == 1 { throw SyntheticPutFailure.failOnce }
                try await retryGate.pass()
            })
        let session = PhotoImportRunSession(
            uploader: uploader,
            reportDiagnostic: { _ in diagnostics.withLock { $0 += 1 } })

        // First upload fails so photo "a" lands in failedUploadPhotos.
        session.start([try photo("a")], runID: "RUN-TEST")
        await session.waitUntilIdle()
        #expect(session.failedUploadPhotos.map(\.id) == ["a"])
        let diagnosticsAfterInitialFailure = diagnostics.withLock { $0 }

        // Interrupting retryPhoto must transition to .interrupted without reporting a new diagnostic.
        session.retryPhoto("a")
        await retryGate.arrivals(1)
        session.interrupt()
        await session.waitUntilIdle()
        #expect(session.phase == .interrupted)
        #expect(diagnostics.withLock { $0 } == diagnosticsAfterInitialFailure)

        // Cancelling continueWithoutFailedUploads must transition to .cancelled without reporting a diagnostic.
        PhotoImportRunUploaderStub.cancelNextResponse.withLock { $0 = "/photoImport/sealBatch" }
        session.continueWithoutFailedUploads()
        await session.waitUntilIdle()
        #expect(session.phase == .cancelled)
        #expect(diagnostics.withLock { $0 } == diagnosticsAfterInitialFailure)
    }
}

enum PhotoLocalAnalysisFixture {
    static func make(
        id: String,
        sha256: String? = nil,
        width: Int = 32,
        height: Int = 24,
        perceptualHash: PerceptualHash64? = nil,
        sourceFingerprint: SourceFingerprint? = nil,
        library: LibraryAssetMetadata? = nil
    ) -> PhotoLocalAnalysis {
        PhotoLocalAnalysis(
            id: id, analyzedAt: Date(timeIntervalSince1970: 0), sha256: sha256 ?? "sha-\(id)",
            perceptualHash: perceptualHash, sourceFingerprint: sourceFingerprint,
            capturedAt: nil, contentType: "image/jpeg", width: width, height: height,
            classifications: [], recognizedText: [],
            featurePrint: PhotoFeaturePrint(revision: "1", data: Data()),
            provenance: PhotoAnalysisProvenance(source: .files, filename: "\(id).jpg"),
            library: library)
    }
}
