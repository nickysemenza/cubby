import CubbyAPI
import CubbyAPISupport
import CubbyKitCore
import Foundation

extension CubbyClient {
    public func uploadImage(_ request: ImageUploadRequest) async throws -> ImageUpload {
        guard request.algorithmRevision == PerceptualHash64.algorithmRevision else {
            throw HashIndex.Failure.unsupportedRevision(request.algorithmRevision)
        }
        var input = InitiateUploadWithoutEntity(
            filename: request.filename, size: request.size, contentType: .imageJpeg)
        guard
            let contentType = type(of: input.contentType).allCases.first(where: {
                $0.rawValue == request.contentType
            })
        else {
            throw PhotoFile.Failure.unsupportedContentType(request.contentType)
        }
        input.contentType = contentType
        if let entity = request.entity {
            input.entityKind = EntityImage(rawValue: entity.rawValue.uppercased())
        }
        input.algorithmRevision = .init(rawValue: Double(request.algorithmRevision))
        input.perceptualHash = request.perceptualHash.hex
        input.sourceFingerprint = .init(
            hash: request.sourceFingerprint.hash.hex,
            aspectRatio: request.sourceFingerprint.aspectRatio)
        input.width = request.width
        input.height = request.height
        let output = try await native_image_uploadImage(body: input)
        return try ImageUpload(output)
    }

    /// Presigns a PDF evidence upload. The returned image id remains pending until
    /// `markUploaded(_:)` succeeds after the exact bytes have been PUT.
    public func uploadDocument(filename: String, size: Int, folder: String? = nil) async throws
        -> ImageUpload
    {
        let input = InitiateDocumentUpload(
            filename: filename, size: size, contentType: .applicationPdf, folder: folder)
        let output = try await native_image_uploadDocument(body: input)
        return try ImageUpload(output)
    }

    /// The server's hash index, or `HashIndex.Failure.unsupportedRevision` when it was computed
    /// with a different algorithm than this build carries.
    public func imageHashIndex() async throws -> ImageHashIndex {
        let result = try await native_image_hashIndex()
        guard let revision = Int(exactly: result.algorithmRevision.rawValue) else {
            throw UnsupportedNativeResponse(
                context: "image hash algorithm revision", raw: .number(result.algorithmRevision.rawValue))
        }
        guard revision == PerceptualHash64.algorithmRevision else {
            throw HashIndex.Failure.unsupportedRevision(revision)
        }
        return result
    }

    public func setPerceptualHashes(_ items: [ImageHashUpdate]) async throws -> SetPerceptualHashesOutput {
        return try await native_image_setPerceptualHashes(
            body:
                .init(
                    algorithmRevision: .init(rawValue: Double(PerceptualHash64.algorithmRevision)),
                    items: items.map { .init(id: $0.id, perceptualHash: $0.perceptualHash.hex) })
        )
    }
}
