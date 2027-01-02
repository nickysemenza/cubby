import CubbyTestSupport
import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto
@testable import CubbyKitWorkflows

/// Shared synthetic ImageOut/ImageDetailOut wire base so image schema updates stay in one place.
enum ImageRowFixture {
    static let nullMetadataKeys = [
        "width", "height", "detectedContentType", "sha256", "renderStatus", "storageStatus",
        "sourcePageUrl", "sourceAssetUrl", "sourceName", "verifiedAt", "capturedAt",
        "capturedAtOffsetMinutes", "captureLocation", "capturePlaceName", "captureDeviceLabel",
        "capturedByPartyId", "provenanceEvidence", "sourceEvidence",
    ]

    static let baseFieldKeys = [
        "representations", "url", "capturedByName", "sightings", "provenanceEvidenceLabel",
    ]

    static func baseRow(overrides: [String: JSONValue] = [:]) -> [String: JSONValue] {
        var row = Dictionary(uniqueKeysWithValues: nullMetadataKeys.map { ($0, JSONValue.null) })
        row.merge(overrides, uniquingKeysWith: { _, next in next })
        return row
    }

    static func baseFields(
        extraKeys: [String] = [], overrides: [String: JSONValue] = [:]
    ) -> [String: JSONValue] {
        let missing = FieldEnvelopeFixture.envelope(result: FieldEnvelopeFixture.missing)
        var fields = Dictionary(uniqueKeysWithValues: (baseFieldKeys + extraKeys).map { ($0, missing) })
        fields.merge(overrides, uniquingKeysWith: { _, next in next })
        return fields
    }
}

@Suite("Open response decoding")
struct OpenResponseDecodingTests {
    /// Regression: generated Codable models used to reject unknown keys on output objects.
    /// A response body must decode with a key this build has never heard of.
    @Test("a response with an unknown key still decodes")
    func unknownResponseKeyIsIgnored() throws {
        let ordinary = ImageRowFixture.baseRow(overrides: [
            "id": "IMG-4K7M",
            "key": "images/4K7M",
            "filename": "photo.jpeg",
            "size": 1024,
            "contentType": "image/jpeg",
            "status": "UPLOADED",
            "source": "unknown",
            "useOriginal": false,
            "captureAttribution": "none",
            "createdAt": "2026-09-21T00:00:00.000Z",
            "updatedAt": "2026-09-21T00:00:00.000Z",
            "fieldFromAFutureServer": ["nested": true],
        ])
        let payload = FieldEnvelopeFixture.row(
            ordinary,
            fields: ImageRowFixture.baseFields(overrides: [
                "url": FieldEnvelopeFixture.envelope(
                    result: FieldEnvelopeFixture.live(
                        FieldEnvelopeFixture.decision(
                            "https://example.test/i/4K7M", provenance: ["kind": "computed"]))),
                "capturedByName": FieldEnvelopeFixture.envelope(
                    result: FieldEnvelopeFixture.live(
                        FieldEnvelopeFixture.emptyDecision("unset", provenance: ["kind": "computed"]))),
            ]))
        let image = try JSONDecoder.cubby().decode(ImageOut.self, from: JSONEncoder().encode(payload))
        #expect(image.filename == "photo.jpeg")
        #expect(image.width == nil)
    }
}
