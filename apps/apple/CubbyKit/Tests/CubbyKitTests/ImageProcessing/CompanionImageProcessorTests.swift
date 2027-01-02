import CoreGraphics
import CryptoKit
import CubbyTestSupport
import Foundation
import FoundationModels
import ImageIO
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto

@Suite("Companion image processor")
struct CompanionImageProcessorTests {
    // A context failure must change the next request, not replay the same greedy loop.
    @Test("Recovers context exhaustion with smaller image and response budgets")
    func recoversDescriptionContextExhaustion() async throws {
        let context = try #require(
            CGContext(
                data: nil, width: 2048, height: 2048, bitsPerComponent: 8, bytesPerRow: 0,
                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        let image = try #require(context.makeImage())
        var attempts: [(Int, Int)] = []
        let result = try await FoundationModelsImageDescriber.describeWithRecovery(image, contextSize: 8192) {
            input, maximum in
            attempts.append((input.width, maximum))
            if attempts.count == 1 {
                throw LanguageModelError.contextSizeExceeded(
                    .init(contextSize: 8192, tokenCount: 8193, debugDescription: "Synthetic context overflow")
                )
            }
            return CompanionImageDescription(
                description: "Synthetic geometric shapes", cutoutEligibility: .ineligible, claims: [])
        }
        #expect(attempts.count == 2)
        #expect(attempts[0].0 == 1024 && attempts[0].1 == 512)
        #expect(attempts[1].0 == 512 && attempts[1].1 == 256)
        #expect(result.description == "Synthetic geometric shapes")
        #expect(result.cutoutEligibility == .ineligible)
        #expect(result.claims.isEmpty)

        // Only an incomplete response at the configured cap justifies a larger request.
        for (complete, outputTokens, expectedAttempts) in [
            (false, 514, 2), (true, 514, 1), (false, 511, 1), (nil, 514, 1),
        ] as [(Bool?, Int, Int)] {
            for repeatTruncation in [false, true] {
                attempts = []
                do {
                    let recovered = try await FoundationModelsImageDescriber.describeWithRecovery(
                        image, contextSize: 8192
                    ) { input, maximum in
                        attempts.append((input.width, maximum))
                        if attempts.count == 1 || repeatTruncation {
                            throw FoundationModelsImageDescriber.StructuredOutputFailure(
                                original: .init(
                                    rawContent: "Synthetic incomplete output",
                                    debugDescription: "Synthetic truncation"),
                                metadata: "synthetic snapshot", responseComplete: complete,
                                outputTokens: attempts.count == 1 ? outputTokens : maximum + 2,
                                maximumResponseTokens: maximum)
                        }
                        return CompanionImageDescription(
                            description: "Synthetic complete description", cutoutEligibility: .eligible,
                            claims: [.init(text: "A visible shape")])
                    }
                    #expect(expectedAttempts == 2 && !repeatTruncation)
                    #expect(recovered.description == "Synthetic complete description")
                    #expect(recovered.cutoutEligibility == .eligible)
                    #expect(recovered.claims == [.init(text: "A visible shape")])
                } catch CompanionImageDescriptionFailure.model(let reason, let retryable) {
                    #expect(expectedAttempts == 1 || repeatTruncation)
                    #expect(!retryable)
                    #expect(reason.contains("synthetic snapshot"))
                }
                #expect(attempts.count == expectedAttempts)
                if attempts.count == 2 {
                    #expect(attempts[1].0 == 1024 && attempts[1].1 == 1024)
                }
            }
        }

        // The SDK accepts an unfinished string as a typed value; that is not a finished answer.
        let incomplete = try GeneratedContent(json: #"{"description":"A synthetic blue shape"#)
        #expect(try incomplete.value(String.self, forProperty: "description") == "A synthetic blue shape")
        #expect(!incomplete.isComplete)
        #expect(throws: GeneratedContent.ParsingError.self) {
            try FoundationModelsImageDescriber.requireComplete(incomplete)
        }
        try FoundationModelsImageDescriber.requireComplete(
            GeneratedContent(json: #"{"description":"A synthetic blue shape"}"#))

        let rawContent = #"{"description":"A metal tool marked 3/8"}"#
        attempts = []
        do {
            _ = try await FoundationModelsImageDescriber.describeWithRecovery(image, contextSize: 8192) {
                input, maximum in
                attempts.append((input.width, maximum))
                throw FoundationModelsImageDescriber.StructuredOutputFailure(
                    original: .init(
                        rawContent: rawContent,
                        debugDescription: "Synthetic missing required cutoutEligibility property"),
                    metadata: "responseStructureAvailable=true, responseComplete=true",
                    responseComplete: true,
                    outputTokens: 64,
                    maximumResponseTokens: maximum)
            }
            Issue.record("An incomplete structured response must fail")
        } catch CompanionImageDescriptionFailure.model(let reason, let retryable) {
            #expect(!retryable)
            #expect(reason.contains("structured_output_invalid"))
            #expect(reason.contains("cutoutEligibility"))
            #expect(reason.contains("3/8"))
        }
        #expect(attempts.count == 1)

        do {
            _ = try await FoundationModelsImageDescriber.describeWithRecovery(image, contextSize: 8192) {
                _, _ in
                throw LanguageModelError.guardrailViolation(
                    .init(debugDescription: "Synthetic response-side diagnostic"))
            }
            Issue.record("A guardrail refusal must remain a failure")
        } catch CompanionImageDescriptionFailure.model(let reason, let retryable) {
            #expect(!retryable)
            #expect(reason.hasPrefix("guardrail_violation: "))
            #expect(reason.contains("Synthetic response-side diagnostic"))
        }
    }

    @Test("Decodes a checksum-verified AVIF catalog source")
    func decodesAVIFCatalogSource() async throws {
        // Synthetic 2 × 3 white image; exercises ImageIO rather than a MIME-only check.
        let bytes = try Self.syntheticAVIF()
        let processor = CompanionImageProcessor(
            download: { _ in bytes },
            put: { _, _, _ in Issue.record("Decoding must not upload a replacement") })
        let decoded = try await processor.decodedSourceImage(
            CompanionImageSource(
                url: URL(string: "https://images.example.invalid/catalog.avif")!,
                sha256: Self.sha256(bytes), contentType: "image/avif"))
        #expect(decoded.image.width == 2)
        #expect(decoded.image.height == 3)
        #expect(decoded.diagnostics.decodeMilliseconds != nil)
    }

    // Normalization must work without Foundation Models, emit real JPEG bytes, and retain
    // the verified original. Oversized sources must be decoded as bounded thumbnails.
    @Test("Normalizes an AVIF for cloud analysis without a native model")
    func normalizesAVIFWithoutNativeModel() async throws {
        let bytes = try Self.syntheticAVIF()
        let upload = UploadProbe()
        let processor = CompanionImageProcessor(
            download: { _ in bytes },
            put: { data, url, contentType in await upload.record(data, url: url, contentType: contentType) })
        let uploadURL = "https://uploads.example.invalid/analysis-stage.jpg"
        let commandBytes = try JSONSerialization.data(withJSONObject: [
            "kind": "describe_image", "jobId": UUID().uuidString,
            "attemptId": UUID().uuidString,
            "deadline": ISO8601DateFormatter().string(from: .now.addingTimeInterval(60)),
            "source": [
                "url": "https://images.example.invalid/catalog.avif",
                "sha256": Self.sha256(bytes), "contentType": "image/avif",
            ],
            "promptRevision": 1, "resultSchemaRevision": 1,
            "analysisOutput": [
                "key": "analysis-stage.jpg", "uploadUrl": uploadURL,
                "contentType": "image/jpeg",
            ],
        ])
        let command = try JSONDecoder.companionImageProcessing.decode(
            ImageProcessingCommand.self, from: commandBytes)
        let result = try await CompanionImageCommandExecutor(
            processor: processor, describer: UnavailableDescriber()
        ).execute(command)
        let encoded = try JSONEncoder.companionImageProcessing.encode(result)
        #expect(String(decoding: encoded, as: UTF8.self).contains("\"status\":\"normalized\""))
        let captured = try #require(await upload.latest)
        #expect(captured.url.absoluteString == uploadURL)
        #expect(captured.contentType == "image/jpeg")
        #expect(captured.data.prefix(3) == Data([0xFF, 0xD8, 0xFF]))
        let size = try #require(ImageEncoding.pixelSize(of: captured.data))
        #expect(size.width == 2 && size.height == 3)
        #expect(captured.data != bytes)
        #expect(String(decoding: encoded, as: UTF8.self).contains(Self.sha256(captured.data)))
        #expect(await upload.count == 1)
    }

    // Regression: an unclassified model error was reported as a retryable `processing_failed`
    // with no message, so a deterministic failure was re-leased forever.
    @Test(
        "Reports a deterministic model failure verbatim and does not retry it",
        arguments: [
            "context_size_exceeded: Content contains 8193 tokens",
            "structured_output_invalid: snapshot=imageWidth=512; "
                + String(repeating: "Synthetic diagnostic. ", count: 20)
                + "rawContent=Synthetic missing required cutoutEligibility property",
        ])
    func reportsDeterministicModelFailure(reason: String) async throws {
        let bytes = try Self.syntheticAVIF()
        let processor = CompanionImageProcessor(
            download: { _ in bytes },
            put: { _, _, _ in Issue.record("A native description must not upload") })
        let commandBytes = try JSONSerialization.data(withJSONObject: [
            "kind": "describe_image", "jobId": UUID().uuidString,
            "attemptId": UUID().uuidString,
            "deadline": ISO8601DateFormatter().string(from: .now.addingTimeInterval(60)),
            "source": [
                "url": "https://images.example.invalid/catalog.avif",
                "sha256": Self.sha256(bytes), "contentType": "image/avif",
            ],
            "promptRevision": 1, "resultSchemaRevision": 1,
        ])
        let command = try JSONDecoder.companionImageProcessing.decode(
            ImageProcessingCommand.self, from: commandBytes)
        let result = try await CompanionImageCommandExecutor(
            processor: processor,
            describer: FailingDescriber(
                failure: .model(reason: reason, retryable: false))
        ).execute(command)
        let encoded = String(
            decoding: try JSONEncoder.companionImageProcessing.encode(result), as: UTF8.self)
        #expect(encoded.contains("\"status\":\"failed\""))
        #expect(encoded.contains("\"retryable\":false"))
        #expect(encoded.contains(reason))
    }

    @Test("Uploads a transparent PNG derived from an unchanged source", .requiresSubjectLiftModels)
    func uploadsTransparentPNGFromUnchangedSource() async throws {
        let sourceBytes = try ImageEncoding.encode(
            TestImages.canvas(width: 600, height: 600, subject: true), as: .png)
        let fixtureURL = FileManager.default.temporaryDirectory.appendingPathComponent(
            "\(UUID().uuidString).png")
        try sourceBytes.write(to: fixtureURL, options: .atomic)
        defer { try? FileManager.default.removeItem(at: fixtureURL) }
        let sourceURL = URL(string: "https://images.example.invalid/original.png")!
        let uploadURL = URL(string: "https://uploads.example.invalid/cutout.png")!
        let upload = UploadProbe()
        let processor = CompanionImageProcessor(
            download: { requestedURL in
                guard requestedURL == sourceURL else { throw URLError(.badURL) }
                return try Data(contentsOf: fixtureURL)
            },
            put: { data, url, contentType in
                await upload.record(data, url: url, contentType: contentType)
            })

        let result = try await processor.makeTransparentCutout(
            source: CompanionImageSource(
                url: sourceURL, sha256: Self.sha256(sourceBytes), contentType: "image/png"),
            output: CompanionImageOutput(uploadURL: uploadURL, contentType: "image/png"))

        guard case .completed(let artifact) = result else {
            Issue.record("Expected Vision to lift the generated foreground subject")
            return
        }
        let captured = try #require(await upload.latest)
        #expect(captured.url == uploadURL)
        #expect(captured.contentType == "image/png")
        #expect(captured.data.prefix(4) == Data([0x89, 0x50, 0x4E, 0x47]))
        #expect(captured.data != sourceBytes)
        #expect(artifact.sha256 == Self.sha256(captured.data))
        #expect(artifact.contentType == "image/png")
        let pixelSize = try #require(ImageEncoding.pixelSize(of: captured.data))
        #expect(pixelSize.width == artifact.width)
        #expect(pixelSize.height == artifact.height)
        #expect(artifact.diagnostics.decodeMilliseconds != nil)
        #expect(artifact.diagnostics.processingMilliseconds != nil)
        #expect(artifact.diagnostics.uploadMilliseconds != nil)
        #expect(artifact.diagnostics.width == artifact.width)
        #expect(artifact.diagnostics.height == artifact.height)
        let imageSource = try #require(CGImageSourceCreateWithData(captured.data as CFData, nil))
        let uploadedImage = try #require(CGImageSourceCreateImageAtIndex(imageSource, 0, nil))
        #expect(Self.containsTransparentPixel(uploadedImage))
        #expect(try Data(contentsOf: fixtureURL) == sourceBytes)
    }

    // Regression: full-resolution lifts from 48 MP photos exceeded the server's 64 MB decode
    // limit and every such cutout failed. Prove both the exact 48 MP cap arithmetic and the
    // end-to-end Vision pipeline cap at a cheap resolution so Debug CI runs in ~1s instead of 120s.
    @Test("Cutout sizing caps 48 MP subjects within the server's 64 MB decode budget")
    func cutoutSizingCapsFortyEightMegapixelSubjects() {
        let cap = SubjectLift.maximumPixelSize
        #expect(cap == 2048)
        #expect((cap * 4 + 1) * cap <= 64 * 1024 * 1024)

        #expect(SubjectLift.cappedPixelSize(width: 8064, height: 6048) == (2048, 1536))
        #expect(SubjectLift.cappedPixelSize(width: 6048, height: 8064) == (1536, 2048))
        #expect(SubjectLift.cappedPixelSize(width: 3200, height: 3200) == (2048, 2048))
        #expect(SubjectLift.cappedPixelSize(width: 1200, height: 800) == (1200, 800))
        #expect(SubjectLift.cappedPixelSize(width: 360, height: 270, maximumPixelSize: 256) == (256, 192))
    }

    @Test("Caps the uploaded cutout's longer side", .requiresSubjectLiftModels)
    func capsCutoutPixelSize() async throws {
        // An oversized 300px subject on a 400px canvas with a 256px cap exercises the exact same
        // downscale-after-crop path as a 48 MP photo against `SubjectLift.maximumPixelSize`.
        let cap = 256
        let sourceBytes = try ImageEncoding.encode(
            TestImages.canvas(width: 400, height: 400, subject: true, subjectDiameter: 300), as: .png)
        let upload = UploadProbe()
        var processor = CompanionImageProcessor(
            download: { _ in sourceBytes },
            put: { data, url, contentType in
                await upload.record(data, url: url, contentType: contentType)
            })
        processor.maximumCutoutPixelSize = cap

        let result = try await processor.makeTransparentCutout(
            source: CompanionImageSource(
                url: URL(string: "https://images.example.invalid/large.png")!,
                sha256: Self.sha256(sourceBytes), contentType: "image/png"),
            output: CompanionImageOutput(
                uploadURL: URL(string: "https://uploads.example.invalid/cutout.png")!,
                contentType: "image/png"))

        guard case .completed(let artifact) = result else {
            Issue.record("Expected Vision to lift the generated foreground subject")
            return
        }
        let captured = try #require(await upload.latest)
        let pixelSize = try #require(ImageEncoding.pixelSize(of: captured.data))
        // The cap covers the subject and the margin around it.
        let longerSide = max(pixelSize.width, pixelSize.height)
        #expect(longerSide <= cap)
        #expect(longerSide > cap * 3 / 4)
        #expect(pixelSize.width == artifact.width)
        #expect(pixelSize.height == artifact.height)
    }

    @Test("Retains an already cut-out original without uploading another cutout")
    func transparentOriginalDoesNotUpload() async throws {
        let context = try #require(
            CGContext(
                data: nil, width: 16, height: 16, bitsPerComponent: 8, bytesPerRow: 64,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.clear(CGRect(x: 0, y: 0, width: 16, height: 16))
        context.setFillColor(CGColor(red: 1, green: 0, blue: 0, alpha: 1))
        context.fillEllipse(in: CGRect(x: 2, y: 2, width: 12, height: 12))
        let bytes = try ImageEncoding.encode(#require(context.makeImage()), as: .png)
        let upload = UploadProbe()
        let processor = CompanionImageProcessor(
            download: { _ in bytes },
            put: { data, url, contentType in await upload.record(data, url: url, contentType: contentType) })
        let result = try await processor.makeTransparentCutout(
            source: CompanionImageSource(
                url: URL(string: "https://images.example.invalid/transparent.png")!,
                sha256: Self.sha256(bytes), contentType: "image/png"),
            output: CompanionImageOutput(
                uploadURL: URL(string: "https://uploads.example.invalid/cutout.png")!,
                contentType: "image/png"))
        #expect(result == .alreadyTransparent)
        #expect(await upload.count == 0)
    }

    // A phone's image-work slots outnumber the lifts its memory can hold at once.
    @Test("Waits for a lift permit before decoding", .timeLimit(.minutes(1)))
    func waitsForLiftPermit() async throws {
        let bytes = try ImageEncoding.encode(
            TestImages.canvas(width: 16, height: 16, subject: false), as: .png)
        let queued = Gate()
        let gate = PhotoVisionGate(permits: 1) { _ in queued.signal() }
        let lifting = Gate()
        let holder = Task { try await gate.withPermit(.background) { try await lifting.pass() } }
        await lifting.arrivals(1)
        var processor = CompanionImageProcessor(
            download: { _ in bytes },
            put: { _, _, _ in Issue.record("A cancelled lift must not upload") })
        processor.liftGate = gate
        let source = CompanionImageSource(
            url: URL(string: "https://images.example.invalid/queued.png")!,
            sha256: Self.sha256(bytes), contentType: "image/png")
        let output = CompanionImageOutput(
            uploadURL: URL(string: "https://uploads.example.invalid/cutout.png")!,
            contentType: "image/png")
        let waiting = Task { [processor] in
            try await processor.makeTransparentCutout(source: source, output: output)
        }
        await queued.arrivals(1)
        #expect(await gate.waitingCount(.background) == 1)

        waiting.cancel()
        await #expect(throws: CancellationError.self) { try await waiting.value }
        lifting.open()
        try await holder.value
        #expect(await gate.heldCount == 0)
    }

    // Regression: a vendor photo padded onto a transparent square was skipped as "already
    // transparent" on every attempt, so its subject was never lifted.
    @Test("Treats only a transparent subject outline as a cutout")
    func cutoutDetection() throws {
        #expect(!CompanionImageProcessor.isCutout(TestImages.canvas(width: 64, height: 48, subject: true)))
        #expect(
            !CompanionImageProcessor.isCutout(
                TestImages.canvas(width: 64, height: 48, subject: true, alpha: true)))
        #expect(
            !CompanionImageProcessor.isCutout(
                try Self.padded(TestImages.canvas(width: 64, height: 48, subject: true))))

        let cutout = try #require(
            CGContext(
                data: nil, width: 64, height: 64, bitsPerComponent: 8, bytesPerRow: 0,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        cutout.clear(CGRect(x: 0, y: 0, width: 64, height: 64))
        cutout.setFillColor(CGColor(red: 0, green: 0, blue: 1, alpha: 1))
        cutout.fillEllipse(in: CGRect(x: 8, y: 8, width: 48, height: 48))
        #expect(CompanionImageProcessor.isCutout(try #require(cutout.makeImage())))
    }

    @Test("Lifts the subject of a photo padded onto a transparent canvas", .requiresSubjectLiftModels)
    func liftsPaddedOriginal() async throws {
        let sourceBytes = try ImageEncoding.encode(
            Self.padded(TestImages.canvas(width: 600, height: 400, subject: true)), as: .png)
        let upload = UploadProbe()
        let processor = CompanionImageProcessor(
            download: { _ in sourceBytes },
            put: { data, url, contentType in
                await upload.record(data, url: url, contentType: contentType)
            })

        let result = try await processor.makeTransparentCutout(
            source: CompanionImageSource(
                url: URL(string: "https://images.example.invalid/padded.png")!,
                sha256: Self.sha256(sourceBytes), contentType: "image/png"),
            output: CompanionImageOutput(
                uploadURL: URL(string: "https://uploads.example.invalid/cutout.png")!,
                contentType: "image/png"))

        guard case .completed = result else {
            Issue.record("Expected Vision to lift the padded subject, got \(result)")
            return
        }
        #expect(await upload.count == 1)
    }

    @Test("Returns no subject without uploading a uniform canvas", arguments: [false, true])
    func uniformCanvasDoesNotUpload(orange: Bool) async throws {
        let canvas = TestImages.canvas(width: 128, height: 128, subject: false)
        let image: CGImage
        if orange {
            let context = CGContext(
                data: nil, width: 128, height: 128, bitsPerComponent: 8, bytesPerRow: 0,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
            context.setFillColor(CGColor(srgbRed: 1, green: 163.0 / 255, blue: 0, alpha: 1))
            context.fill(CGRect(x: 0, y: 0, width: 128, height: 128))
            image = context.makeImage()!
        } else {
            image = canvas
        }
        let sourceBytes = try ImageEncoding.encode(image, as: .png)
        let upload = UploadProbe()
        let processor = CompanionImageProcessor(
            download: { _ in sourceBytes },
            put: { data, url, contentType in
                await upload.record(data, url: url, contentType: contentType)
            })

        let result = try await processor.makeTransparentCutout(
            source: CompanionImageSource(
                url: URL(string: "https://images.example.invalid/uniform.png")!,
                sha256: Self.sha256(sourceBytes), contentType: "image/png"),
            output: CompanionImageOutput(
                uploadURL: URL(string: "https://uploads.example.invalid/cutout.png")!,
                contentType: "image/png"))

        #expect(result == .noSubject)
        #expect(await upload.count == 0)
    }

    @Test(
        "Applies orientation when decoding JPEG and HEIC originals",
        arguments: [
            ("public.jpeg", "image/jpeg", "jpg"),
            ("public.heic", "image/heic", "heic"),
        ])
    func appliesExifOrientation(type: String, contentType: String, fileExtension: String) async throws {
        let rawImage = TestImages.canvas(width: 80, height: 40, subject: true)
        let sourceBytes = try Self.encoded(rawImage, type: type, orientation: 6)
        let upload = UploadProbe()
        let processor = CompanionImageProcessor(
            download: { _ in sourceBytes },
            put: { data, url, contentType in
                await upload.record(data, url: url, contentType: contentType)
            })

        let decoded = try await processor.decodedSourceImage(
            CompanionImageSource(
                url: URL(string: "https://images.example.invalid/oriented.\(fileExtension)")!,
                sha256: Self.sha256(sourceBytes), contentType: contentType))

        #expect(decoded.image.width == 40)
        #expect(decoded.image.height == 80)
        #expect(decoded.diagnostics.orientation == 6)
        #expect(decoded.diagnostics.width == 40)
        #expect(decoded.diagnostics.height == 80)
        #expect(await upload.count == 0)
    }

    @Test("Rejects changed source bytes before decoding or upload")
    func rejectsChecksumMismatch() async throws {
        let bytes = Data("not the expected image".utf8)
        let upload = UploadProbe()
        let processor = CompanionImageProcessor(
            download: { _ in bytes },
            put: { data, url, contentType in
                await upload.record(data, url: url, contentType: contentType)
            })
        let source = CompanionImageSource(
            url: URL(string: "https://images.example.invalid/original.heic")!,
            sha256: String(repeating: "0", count: 64), contentType: "image/heic")
        let output = CompanionImageOutput(
            uploadURL: URL(string: "https://uploads.example.invalid/variant.png")!,
            contentType: "image/png")

        await #expect(throws: CompanionImageProcessor.Failure.sourceChecksumMismatch) {
            try await processor.makeTransparentCutout(source: source, output: output)
        }
        #expect(await upload.count == 0)
    }

    @Test("Rejects a non-PNG derivative before downloading")
    func rejectsNonPNGOutput() async throws {
        let download = DownloadProbe()
        let processor = CompanionImageProcessor(
            download: { url in try await download.fetch(url) },
            put: { _, _, _ in })
        let source = CompanionImageSource(
            url: URL(string: "https://images.example.invalid/original.jpg")!,
            sha256: Self.sha256(Data()), contentType: "image/jpeg")
        let output = CompanionImageOutput(
            uploadURL: URL(string: "https://uploads.example.invalid/variant.jpg")!,
            contentType: "image/jpeg")

        await #expect(
            throws: CompanionImageProcessor.Failure.unsupportedOutputContentType("image/jpeg")
        ) {
            try await processor.makeTransparentCutout(source: source, output: output)
        }
        #expect(await download.count == 0)
    }

    private static func syntheticAVIF() throws -> Data {
        return try #require(
            Data(
                base64Encoded:
                    "AAAAHGZ0eXBhdmlmAAAAAG1pZjFhdmlmbWlhZgAAANZtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAAA+gABAAAAAAAAACEAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABhdjAxAAAAAA5waXRtAAAAAAABAAAAVmlwcnAAAAA4aXBjbwAAAAxhdjFDgUBsAAAAABRpc3BlAAAAAAAAAAIAAAADAAAAEHBpeGkAAAAAAwwMDAAAABZpcG1hAAAAAAAAAAEAAQOBAgMAAAApbWRhdBIACghYAHNaAhoNwjITGUeHhiGJpppmgAAAkD+bDGCKZg=="
            ))
    }

    /// An opaque photo centered on a transparent square canvas, as vendor listings pad images.
    private static func padded(_ image: CGImage) throws -> CGImage {
        let side = max(image.width, image.height) + 40
        let context = try #require(
            CGContext(
                data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: 0,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.clear(CGRect(x: 0, y: 0, width: side, height: side))
        context.draw(
            image,
            in: CGRect(
                x: (side - image.width) / 2, y: (side - image.height) / 2, width: image.width,
                height: image.height))
        return try #require(context.makeImage())
    }

    private static func sha256(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    static func encodeWithProperties(
        _ image: CGImage, type: String, properties: [CFString: Any]
    ) throws -> Data {
        let data = NSMutableData()
        let destination = try #require(
            CGImageDestinationCreateWithData(data, type as CFString, 1, nil))
        CGImageDestinationAddImage(destination, image, properties as CFDictionary)
        guard CGImageDestinationFinalize(destination) else {
            throw ImageEncoding.Failure.cannotEncode
        }
        return data as Data
    }

    private static func encoded(_ image: CGImage, type: String, orientation: Int) throws -> Data {
        try encodeWithProperties(
            image, type: type, properties: [kCGImagePropertyOrientation: orientation])
    }

    private static func containsTransparentPixel(_ image: CGImage) -> Bool {
        var pixels = [UInt8](repeating: 0, count: image.width * image.height * 4)
        return pixels.withUnsafeMutableBytes { buffer in
            guard
                let context = CGContext(
                    data: buffer.baseAddress, width: image.width, height: image.height,
                    bitsPerComponent: 8, bytesPerRow: image.width * 4,
                    space: CGColorSpace(name: CGColorSpace.sRGB)!,
                    bitmapInfo: CGBitmapInfo.byteOrder32Big.rawValue
                        | CGImageAlphaInfo.premultipliedLast.rawValue)
            else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
            let bytes = buffer.bindMemory(to: UInt8.self)
            return stride(from: 3, to: bytes.count, by: 4).contains { bytes[$0] < 255 }
        }
    }
}

@Suite("Companion result outbox")
struct CompanionResultOutboxTests {
    private struct PendingResult: Codable, Sendable, Equatable {
        let value: String
    }

    @Test("Persists results until the matching acknowledgement")
    func persistsUntilAcknowledged() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(
            UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let url = directory.appendingPathComponent("outbox.json")
        let first = CompanionResultOutbox<PendingResult>(fileURL: url)

        try await first.record(PendingResult(value: "finished"), for: "job:attempt")
        try await first.record(PendingResult(value: "kept"), for: "other:attempt")

        let restored = CompanionResultOutbox<PendingResult>(fileURL: url)
        #expect(try await restored.result(for: "job:attempt") == PendingResult(value: "finished"))
        try await restored.acknowledge("job:attempt")

        let reloaded = CompanionResultOutbox<PendingResult>(fileURL: url)
        #expect(try await reloaded.result(for: "job:attempt") == nil)
        #expect(try await reloaded.result(for: "other:attempt") == PendingResult(value: "kept"))
        #expect(try await reloaded.pending().map(\.key) == ["other:attempt"])
    }

    @Test("Retries loading after a replay file decode failure")
    func retriesAfterDecodeFailure() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(
            UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let url = directory.appendingPathComponent("outbox.json")
        try Data("invalid".utf8).write(to: url)
        let outbox = CompanionResultOutbox<PendingResult>(fileURL: url)

        await #expect(throws: DecodingError.self) {
            _ = try await outbox.pending()
        }
        try JSONEncoder.companionImageProcessing.encode([
            "job:attempt": PendingResult(value: "finished")
        ]).write(to: url, options: .atomic)

        #expect(try await outbox.result(for: "job:attempt") == PendingResult(value: "finished"))
    }

    @Test("Evaluates uncropped Vision mask quality thresholds")
    func evaluatesSubjectLiftMaskQualityGate() {
        #expect(
            SubjectLiftMaskQuality.evaluateRejection(
                foregroundShare: 0.38,
                dominantInstanceShare: 0.92,
                edgeContactShare: 0.10,
                instanceCount: 1
            ) == nil
        )
        #expect(
            SubjectLiftMaskQuality.evaluateRejection(
                foregroundShare: 0.01,
                dominantInstanceShare: 1.0,
                edgeContactShare: 0.0,
                instanceCount: 1
            ) == "subject_too_small"
        )
        #expect(
            SubjectLiftMaskQuality.evaluateRejection(
                foregroundShare: 0.95,
                dominantInstanceShare: 1.0,
                edgeContactShare: 0.20,
                instanceCount: 1
            ) == "subject_fills_frame"
        )
        #expect(
            SubjectLiftMaskQuality.evaluateRejection(
                foregroundShare: 0.55,
                dominantInstanceShare: 0.80,
                edgeContactShare: 0.62,
                instanceCount: 1
            ) == "excessive_edge_contact"
        )
        #expect(
            SubjectLiftMaskQuality.evaluateRejection(
                foregroundShare: 0.45,
                dominantInstanceShare: 0.22,
                edgeContactShare: 0.15,
                instanceCount: 6
            ) == "fragmented_multi_subject"
        )
    }
}

private actor UploadProbe {
    struct Entry: Sendable {
        let data: Data
        let url: URL
        let contentType: String
    }

    private var uploads: [Entry] = []

    var count: Int { uploads.count }
    var latest: Entry? { uploads.last }

    func record(_ data: Data, url: URL, contentType: String) {
        uploads.append(Entry(data: data, url: url, contentType: contentType))
    }
}

private actor DownloadProbe {
    private(set) var count = 0

    func fetch(_: URL) throws -> Data {
        count += 1
        return Data()
    }
}

private struct UnavailableDescriber: CompanionImageDescribing {
    func availability() -> CompanionImageDescriptionAvailability { .unavailable }
    func describe(_ image: CGImage) async throws -> CompanionImageDescription {
        Issue.record("JPEG normalization must not invoke Foundation Models")
        throw CompanionImageDescriptionFailure.unavailable
    }
}

private struct FailingDescriber: CompanionImageDescribing {
    let failure: CompanionImageDescriptionFailure
    func availability() -> CompanionImageDescriptionAvailability { .available }
    func describe(_ image: CGImage) async throws -> CompanionImageDescription { throw failure }
}
