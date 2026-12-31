import CoreGraphics
import CubbyAPI
import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto

/// A solid canvas with an optional shaded sphere for Vision to isolate.
enum TestImages {
    static func canvas(
        width: Int, height: Int, subject: Bool, alpha: Bool = false, subjectDiameter: Double? = nil
    ) -> CGImage {
        let context = CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: (alpha ? CGImageAlphaInfo.premultipliedLast : CGImageAlphaInfo.noneSkipLast).rawValue
        )!
        context.setFillColor(CGColor(srgbRed: 0.96, green: 0.96, blue: 0.95, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        if subject {
            // A shaded sphere with a soft shadow reads as an object to the foreground model,
            // where a flat square reads as pattern.
            let radius = (subjectDiameter ?? Double(min(width, height)) / 2) / 2
            let center = CGPoint(x: Double(width) / 2, y: Double(height) / 2)
            context.saveGState()
            context.setShadow(
                offset: CGSize(width: radius / 6, height: -radius / 6), blur: radius / 3,
                color: CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.45))
            context.setFillColor(CGColor(srgbRed: 0.15, green: 0.2, blue: 0.5, alpha: 1))
            context.fillEllipse(
                in: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
            context.restoreGState()
            let gradient = CGGradient(
                colorsSpace: CGColorSpace(name: CGColorSpace.sRGB)!,
                colors: [
                    CGColor(srgbRed: 0.55, green: 0.62, blue: 0.95, alpha: 1),
                    CGColor(srgbRed: 0.05, green: 0.08, blue: 0.3, alpha: 1),
                ] as CFArray,
                locations: [0, 1]
            )!
            context.saveGState()
            context.addEllipse(
                in: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
            context.clip()
            context.drawRadialGradient(
                gradient, startCenter: CGPoint(x: center.x - radius / 3, y: center.y + radius / 3),
                startRadius: 0,
                endCenter: center, endRadius: radius * 1.2, options: []
            )
            context.restoreGState()
        }
        return context.makeImage()!
    }
}

@Suite("ImageEncoding")
struct ImageEncodingTests {
    @Test func downscalesTheLongerSideAndKeepsAspect() throws {
        let image = TestImages.canvas(width: 4000, height: 3000, subject: false)
        let scaled = try ImageEncoding.downscaled(image, maxPixelSize: 2048)
        #expect(scaled.width == 2048)
        #expect(scaled.height == 1536)
        let small = TestImages.canvas(width: 640, height: 480, subject: false)
        #expect(try ImageEncoding.downscaled(small, maxPixelSize: 2048) === small)
    }

    @Test func encodesJPEGAndPNGWithTheDeclaredTypes() throws {
        let image = TestImages.canvas(width: 320, height: 200, subject: true)
        let jpeg = try ImageEncoding.encode(image, as: .jpeg)
        let png = try ImageEncoding.encode(image, as: .png)
        #expect(jpeg.prefix(3) == Data([0xFF, 0xD8, 0xFF]))
        #expect(png.prefix(4) == Data([0x89, 0x50, 0x4E, 0x47]))
        let size = try #require(ImageEncoding.pixelSize(of: jpeg))
        #expect(size == (320, 200))
        #expect(ImageEncoding.Format.jpeg.contentType == "image/jpeg")
        #expect(ImageEncoding.Format.png.fileExtension == "png")
    }
}

@Suite("SubjectLift", .requiresSubjectLiftModels)
struct SubjectLiftTests {
    @Test func liftsAShadedSphereOffAPaleCanvas() async throws {
        let image = TestImages.canvas(width: 600, height: 600, subject: true)
        let lifted = try await SubjectLift.lift(image)
        #expect(lifted.foundSubject)
        // Cropped to the subject's extent, so strictly smaller than the canvas.
        #expect(lifted.image.width < image.width)
        #expect(lifted.image.height < image.height)
        #expect(lifted.image.width > 0)
        #expect(
            lifted.image.alphaInfo != .none && lifted.image.alphaInfo != .noneSkipLast
                && lifted.image.alphaInfo != .noneSkipFirst)
    }

    /// A ring standing on a table: its cast shadow goes and its opening shows through.
    @Test func dropsTheShadowAndOpensTheRing() async throws {
        let size = 900
        let context = try #require(
            CGContext(
                data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
                space: CGColorSpace(name: CGColorSpace.sRGB)!,
                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.setFillColor(CGColor(srgbRed: 0.86, green: 0.8, blue: 0.7, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: size, height: size))
        context.setShadow(
            offset: CGSize(width: 36, height: -36), blur: 24,
            color: CGColor(srgbRed: 0.2, green: 0.15, blue: 0.1, alpha: 0.6))
        context.setStrokeColor(CGColor(srgbRed: 0.1, green: 0.2, blue: 0.5, alpha: 1))
        context.setLineWidth(90)
        context.strokeEllipse(in: CGRect(x: 225, y: 225, width: 450, height: 450))
        let lifted = try await SubjectLift.lift(try #require(context.makeImage()))
        #expect(lifted.foundSubject)
        // The ring alone is 540 across; its shadow reaches 36 further.
        #expect(abs(lifted.image.width - 540) < 16)
        #expect(abs(lifted.image.height - 540) < 16)
        let middle = CGRect(x: lifted.image.width / 2, y: lifted.image.height / 2, width: 1, height: 1)
        let center = try #require(lifted.image.cropping(to: middle.insetBy(dx: -20, dy: -20)))
        #expect(CompanionImageProcessor.alphaCoverage(center)?.interiorTransparency == 1)
    }

    @Test func uniformCanvasHasNoSubjectAndComesBackUntouched() async throws {
        let image = TestImages.canvas(width: 400, height: 300, subject: false)
        let lifted = try await SubjectLift.lift(image)
        #expect(!lifted.foundSubject)
        #expect(lifted.image === image)
    }

}

final class StubPhotoService: PhotoService, Sendable {
    enum Call: Equatable, Sendable {
        case create(ImageUploadRequest), put(URL, String, Int), mark(ImageCode)
        case attach([ImageCode], EntityKey, String), ids(EntityKey, String)
        case order([ImageCode], EntityKey, String)
    }

    let calls = Mutex<[Call]>([])
    let existing: [ImageCode]
    let remainingMarkFailures: Mutex<Int>
    private let scriptedUploads: [ImageUpload]
    private let nextUploadIndex = Mutex(0)

    init(existing: [ImageCode] = [], markFailures: Int = 0, uploads: [ImageUpload] = []) {
        self.existing = existing
        remainingMarkFailures = Mutex(markFailures)
        scriptedUploads = uploads
    }

    func record(_ call: Call) { calls.withLock { $0.append(call) } }

    func createUpload(_ request: ImageUploadRequest) async throws -> ImageUpload {
        record(.create(request))
        if !scriptedUploads.isEmpty {
            let index = nextUploadIndex.withLock { current -> Int in
                let selected = min(current, scriptedUploads.count - 1)
                current += 1
                return selected
            }
            return scriptedUploads[index]
        }
        return ImageUpload(
            uploadUrl: URL(string: "https://uploads.example/x")!, imageId: ImageCode("IMG-2345"), key: "k",
            url: URL(string: "https://images.example/x.jpg")!)
    }

    func markUploaded(_ id: ImageCode) async throws {
        record(.mark(id))
        let shouldFail = remainingMarkFailures.withLock { count in
            guard count > 0 else { return false }
            count -= 1
            return true
        }
        if shouldFail { throw URLError(.networkConnectionLost) }
    }

    func attachImages(_ ids: [ImageCode], to entity: EntityKey, id: String) async throws {
        record(.attach(ids, entity, id))
    }

    func imageIDs(entity: EntityKey, id: String) async throws -> [ImageCode] {
        record(.ids(entity, id))
        return existing
    }

    func setImageOrder(_ order: [ImageCode], entity: EntityKey, id: String) async throws {
        record(.order(order, entity, id))
    }
}

@Suite("PhotoUploader", .timeLimit(.minutes(1)))
struct PhotoUploaderTests {
    let image = TestImages.canvas(width: 3000, height: 1500, subject: true)

    @Test func temporarySourceSurvivesAnAsynchronousPut() async throws {
        let original = try ImageEncoding.encode(
            TestImages.canvas(width: 120, height: 80, subject: true), as: .png)
        let uploadedURL = Mutex<URL?>(nil)
        let pending = PendingImageUpload(service: StubPhotoService()) { fileURL, _, _, _ throws in
            uploadedURL.withLock { $0 = fileURL }
            // Suspend once, as a real transfer does, before reading the file.
            await Task.yield()
            #expect(try Data(contentsOf: fileURL) == original)
        }
        _ = try await pending.upload(
            PreparedPhoto.prepare(
                file: PhotoFile.materialize(original, filename: "temporary.png")),
            entity: .gardenEntry)
        let url = try #require(uploadedURL.withLock { $0 })
        #expect(!FileManager.default.fileExists(atPath: url.path))
    }

    @Test func uploadsInTheServerOrderAndOrdersTheCoverSecond() async throws {
        let service = StubPhotoService(existing: [ImageCode("IMG-0001"), ImageCode("IMG-2345")])
        let uploader = PhotoUploader(service: service) { fileURL, url, contentType, _ in
            service.record(.put(url, contentType, try Data(contentsOf: fileURL).count))
        }
        let steps = Mutex<[PhotoUploader.Step]>([])
        let outcome = try await uploader.upload(
            .init(
                image: image, format: .jpeg, entity: .product, entityID: "PRD-2345", makeCover: true,
                filenameBase: "shelf"),
            progress: { step in steps.withLock { $0.append(step) } }
        )
        let calls = service.calls.withLock { $0 }
        try #require(calls.count == 6)
        guard case .create(let request) = calls[0] else {
            Issue.record("expected create"); return
        }
        #expect(request.filename == "shelf.jpg")
        #expect(request.contentType == "image/jpeg")
        #expect(request.entity == .product)
        #expect(request.size == outcome.byteCount)
        #expect(request.width == 3000)
        #expect(request.height == 1500)
        #expect(request.algorithmRevision == 1)
        guard case .put(_, let putType, let putSize) = calls[1] else { Issue.record("expected put"); return }
        // The PUT carries exactly the bytes and content type that were presigned.
        #expect(putType == request.contentType)
        #expect(putSize == request.size)
        #expect(calls[2] == .mark(ImageCode("IMG-2345")))
        #expect(calls[3] == .attach([ImageCode("IMG-2345")], .product, "PRD-2345"))
        #expect(calls[4] == .ids(.product, "PRD-2345"))
        // New first, existing after, the new id not repeated.
        #expect(calls[5] == .order([ImageCode("IMG-2345"), ImageCode("IMG-0001")], .product, "PRD-2345"))
        #expect(steps.withLock { $0 } == PhotoUploader.Step.allCases)
        #expect(outcome.imageID == ImageCode("IMG-2345"))
        #expect(outcome.byteCount > 0)
    }

    @Test func withoutMakeCoverThereIsOnePatch() async throws {
        let service = StubPhotoService()
        let uploader = PhotoUploader(service: service) { _, _, _, _ in }
        _ = try await uploader.upload(.init(image: image, entity: .purchase, entityID: "PUR-2345"))
        let calls = service.calls.withLock { $0 }
        try #require(calls.count == 3)
        #expect(calls[1] == .mark(ImageCode("IMG-2345")))
        #expect(calls[2] == .attach([ImageCode("IMG-2345")], .purchase, "PUR-2345"))
    }

    @Test func existingImageAttachesAndOrdersWithoutUploadingOrMarking() async throws {
        let service = StubPhotoService(existing: [ImageCode("IMG-0001"), ImageCode("IMG-2345")])
        let uploader = PhotoUploader(service: service) { _, _, _, _ in
            Issue.record("existing image should not PUT bytes")
        }
        try await uploader.attachExisting(
            ImageCode("IMG-2345"), entity: .product, entityID: "PRD-2345", makeCover: true)

        #expect(
            service.calls.withLock { $0 } == [
                .attach([ImageCode("IMG-2345")], .product, "PRD-2345"),
                .ids(.product, "PRD-2345"),
                .order([ImageCode("IMG-2345"), ImageCode("IMG-0001")], .product, "PRD-2345"),
            ])
    }

    /// `makeCover` is not a product-only affordance: any entity whose update body takes
    /// `imageOrder` gets the same read-then-reorder pair, keyed by the request's own entity.
    @Test func setImageOrderSendsImageOrderForAnyEntity() async throws {
        let service = StubPhotoService(existing: [ImageCode("IMG-0001")])
        let uploader = PhotoUploader(service: service) { _, _, _, _ in }
        try await uploader.attachExisting(
            ImageCode("IMG-2345"), entity: .location, entityID: "LOC-2345", makeCover: true)

        #expect(
            service.calls.withLock { $0 } == [
                .attach([ImageCode("IMG-2345")], .location, "LOC-2345"),
                .ids(.location, "LOC-2345"),
                .order([ImageCode("IMG-2345"), ImageCode("IMG-0001")], .location, "LOC-2345"),
            ])
    }

    @Test func originalFileUploadsExactBytesAndActualContainerMetadata() async throws {
        let service = StubPhotoService()
        let original = try ImageEncoding.encode(
            TestImages.canvas(width: 413, height: 271, subject: true), as: .png)
        let file = try PhotoFile.materialize(
            data: original, filename: "original.png", contentType: "image/png")
        let uploaded = Mutex<Data?>(nil)
        let uploader = PhotoUploader(service: service) { fileURL, _, _, _ in
            let data = try Data(contentsOf: fileURL)
            uploaded.withLock { $0 = data }
        }

        _ = try await uploader.upload(
            .init(file: file, entity: .purchase, entityID: "PUR-2345"))

        #expect(uploaded.withLock { $0 } == original)
        guard case .create(let request) = service.calls.withLock({ $0 }).first else {
            Issue.record("expected create")
            return
        }
        #expect(request.filename == "original.png")
        #expect(request.contentType == "image/png")
        #expect(request.size == original.count)
        #expect(request.width == 413)
        #expect(request.height == 271)
    }

    @Test func aFailedPutStopsBeforeMarking() async throws {
        let service = StubPhotoService()
        let uploader = PhotoUploader(service: service) { _, _, _, _ in
            throw CubbyAPIError(status: 403, operationID: "presigned.put", detail: nil)
        }
        await #expect(throws: PhotoUploader.Failure.self) {
            _ = try await uploader.upload(.init(image: image, entity: .product, entityID: "PRD-2345"))
        }
        #expect(service.calls.withLock { $0 }.count == 1)
    }

    @Test func retriesMarkingWithoutUploadingTheSuccessfulPhotoAgain() async throws {
        let service = StubPhotoService(markFailures: 1)
        let uploader = PhotoUploader(service: service) { fileURL, url, contentType, _ in
            service.record(.put(url, contentType, try Data(contentsOf: fileURL).count))
        }
        let request = PhotoUploader.Request(image: image, entity: .product, entityID: "PRD-2345")
        var checkpoint: PhotoUploader.Checkpoint?
        do {
            _ = try await uploader.upload(request)
            Issue.record("Expected the first mark to fail")
        } catch let failure as PhotoUploader.Failure {
            checkpoint = failure.checkpoint
        }
        let resumed = try #require(checkpoint)
        _ = try await uploader.upload(request, resuming: resumed)
        let calls = service.calls.withLock { $0 }
        #expect(calls.filter { if case .create = $0 { true } else { false } }.count == 1)
        #expect(calls.filter { if case .put = $0 { true } else { false } }.count == 1)
        #expect(calls.filter { if case .mark = $0 { true } else { false } }.count == 2)
        #expect(calls.filter { if case .attach = $0 { true } else { false } }.count == 1)
    }

    @Test func imageUploadDecodes() throws {
        let upload = try Fixtures.decode(ImageUpload.self, from: "image-upload.json")
        #expect(upload.imageId == ImageCode("IMG-2345"))
        #expect(upload.uploadUrl.host() == "uploads.example")
    }

    @Test func acceptsImagesFollowsTheGeneratedTable() {
        #expect(EntityCatalog[.product].acceptsImages)
        #expect(EntityCatalog[.purchase].acceptsImages)
        // Vendor owns a single logo FK rather than an image-association gallery.
        #expect(!EntityCatalog[.vendor].acceptsImages)
    }
}

@Suite("PendingImageUploader")
struct PendingImageUploaderTests {
    /// The record mutation that attaches a pending batch marks it uploaded; this path must not.
    @Test func leavesCompletedPhotosPendingForTheEntryWorkflow() async throws {
        let firstURL = try #require(URL(string: "https://uploads.example/first"))
        let secondURL = try #require(URL(string: "https://uploads.example/second"))
        let service = StubPhotoService(uploads: [
            ImageUpload(
                uploadUrl: firstURL, imageId: ImageCode("IMG-1001"), key: "k1",
                url: try #require(URL(string: "https://images.example/first.jpg"))),
            ImageUpload(
                uploadUrl: secondURL, imageId: ImageCode("IMG-1002"), key: "k2",
                url: try #require(URL(string: "https://images.example/second.jpg"))),
        ])
        let uploader = PendingImageUploader(entity: .gardenEntry, service: service) {
            fileURL, url, contentType, _ in
            service.record(.put(url, contentType, try Data(contentsOf: fileURL).count))
        }
        let first = TestImages.canvas(width: 1200, height: 800, subject: true)
        let second = TestImages.canvas(width: 900, height: 600, subject: false)
        let ids = try await uploader.upload([first, second])

        #expect(ids == [ImageCode("IMG-1001"), ImageCode("IMG-1002")])
        let calls = service.calls.withLock { $0 }
        try #require(calls.count == 4)
        guard case .create(let firstCreate) = calls[0],
            case .put(let firstPutURL, let firstPutType, let firstPutSize) = calls[1],
            case .create(let secondCreate) = calls[2],
            case .put(let secondPutURL, let secondPutType, let secondPutSize) = calls[3]
        else {
            Issue.record("expected ordered create/put pairs, got \(calls)")
            return
        }
        #expect(firstPutURL == firstURL)
        #expect(firstPutType == firstCreate.contentType)
        #expect(firstPutSize == firstCreate.size)
        #expect(secondPutURL == secondURL)
        #expect(secondPutType == secondCreate.contentType)
        #expect(secondPutSize == secondCreate.size)
        #expect(calls.filter { if case .attach = $0 { true } else { false } }.isEmpty)
        #expect(calls.filter { if case .mark = $0 { true } else { false } }.isEmpty)
    }
}

private typealias PresignedStub = StubURLProtocol<PresignedUploadTests>

@Suite("PresignedUpload", .serialized)
struct PresignedUploadTests {
    @Test func putSendsOnlyContentTypeAndTheBytes() async throws {
        let seen = Mutex<(method: String?, headers: [String: String], body: Data)?>(nil)
        PresignedStub.handler.withLock { handler in
            handler = { request in
                do {
                    let body = try StubNetworking.requestBody(request)
                    seen.withLock { $0 = (request.httpMethod, request.allHTTPHeaderFields ?? [:], body) }
                } catch {
                    Issue.record(error)
                    return (500, Data())
                }
                return (200, Data())
            }
        }
        let bytes = try ImageEncoding.encode(
            TestImages.canvas(width: 24, height: 12, subject: true), as: .jpeg)
        let file = try PhotoFile.materialize(
            bytes, filename: "transport.jpg", contentType: "image/jpeg")
        try await PresignedUpload.putFile(
            file.url, to: URL(string: "https://uploads.example/x")!, contentType: file.contentType,
            session: PresignedStub.session())
        let request = try #require(seen.withLock { $0 })
        #expect(request.method == "PUT")
        #expect(request.headers["Content-Type"] == "image/jpeg")
        #expect(request.headers["Authorization"] == nil)
        #expect(request.headers["x-api-key"] == nil)
        // `PresignedUpload` never goes through `NativeHTTPTransport`, so it never carries the
        // identity headers every other request does (apps/apple/AGENTS.md: "Presigned image PUTs
        // send only Content-Type").
        #expect(request.headers["User-Agent"] == nil)
        #expect(request.headers["X-Cubby-Device"] == nil)
        #expect(request.body == bytes)
    }

    @Test func rejectedPutThrowsWithTheStatus() async throws {
        PresignedStub.handler.withLock { $0 = { _ in (403, Data("<xml>AccessDenied</xml>".utf8)) } }
        do {
            try await PresignedUpload.put(
                Data([1]), to: URL(string: "https://uploads.example/x")!, contentType: "image/png",
                session: PresignedStub.session())
            Issue.record("expected a throw")
        } catch let error as CubbyAPIError {
            #expect(error.status == 403)
            #expect(error.detail == nil)
        }
    }
}

@Suite("PhotoDiagnostics")
struct PhotoDiagnosticsTests {
    @Test func rejectsUnreadableStoredAnalysis() {
        var payload = ImageAnalysisOutputValue(Self.analysis(classifierIdentifier: "book", confidence: 0.9))
        #expect(PhotoLocalAnalysis(payload: payload)?.featurePrint.data == Data())
        payload.featurePrint.data = "invalid!"
        #expect(PhotoLocalAnalysis(payload: payload) == nil)
        payload.featurePrint.data = "AQ=="
        payload.provenance.source = .init(rawValue: "unknown-source")
        #expect(PhotoLocalAnalysis(payload: payload) == nil)
    }

    private static func analysis(classifierIdentifier: String, confidence: Double) -> PhotoLocalAnalysis {
        PhotoLocalAnalysis(
            id: "photo", analyzedAt: Date(timeIntervalSince1970: 0), sha256: "sha",
            capturedAt: nil, contentType: "image/jpeg", width: 32, height: 24,
            classifications: [PhotoClassification(identifier: classifierIdentifier, confidence: confidence)],
            recognizedText: [], featurePrint: PhotoFeaturePrint(revision: "1", data: Data()),
            provenance: PhotoAnalysisProvenance(source: .files, filename: "photo.jpg"))
    }

    private static func file() throws -> PhotoFile {
        try PhotoFile.materialize(
            try ImageEncoding.encode(TestImages.canvas(width: 32, height: 24, subject: false), as: .jpeg),
            filename: "photo.jpg")
    }

    /// `PhotoDiagnostics.report` is what both `suggestedSource`'s "Suggested: …" chip and the CLI's
    /// `routing` dump are built from: a classification whose identifier *is* a uniquely-labelled
    /// entity's label (the grid's exact-label semantics) at/above the shared classifier bar must
    /// flag that entity — and win `suggestedSource` — while dropping just below must un-flag it
    /// without touching any other entity's verdict, and the report always carries exactly one
    /// verdict per routing policy.
    @Test("routing verdict tracks the classifier bar", arguments: [true, false])
    func routingVerdictTracksMinimumScore(above: Bool) async throws {
        let candidate = PhotoImportCatalog.routingPolicies
            .sorted { $0.key.rawValue < $1.key.rawValue }
            .compactMap { key, policy in
                policy.classifierLabels.first { label in
                    PhotoImportCatalog.routingPolicies.values.allSatisfy { other in
                        other == policy || !other.classifierLabels.contains(label)
                    }
                }.map { (key, $0) }
            }
            .first
        let (key, identifier) = try #require(candidate)
        let bar = PhotoEvidenceScorer.classifierMinimumConfidence
        let confidence = above ? bar : bar.nextDown

        let report = await PhotoDiagnostics.report(
            analysis: Self.analysis(classifierIdentifier: identifier, confidence: confidence),
            file: try Self.file(), includeFeaturePrintData: false, runSemantic: false)

        #expect(report.routing.count == PhotoImportCatalog.routingPolicies.count)
        let verdict = try #require(report.routing.first { $0.entity == key })
        #expect(verdict.meetsMinimumScore == above)
        #expect(verdict.classifierIdentifier == identifier)
        #expect(report.routing.filter(\.meetsMinimumScore).map(\.entity) == (above ? [key] : []))
        #expect(report.suggestedSource == (above ? key : nil))
    }
}
