import CubbyTestSupport
import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto
@testable import CubbyKitWorkflows

@Suite("Open response decoding")
struct OpenResponseDecodingTests {
    /// Regression: generated Codable models used to reject unknown keys on output objects.
    /// A response body must decode with a key this build has never heard of.
    @Test("a response with an unknown key still decodes")
    func unknownResponseKeyIsIgnored() throws {
        let body = """
            {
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
              "width": null,
              "height": null,
              "detectedContentType": null,
              "sha256": null,
              "renderStatus": null,
              "storageStatus": null,
              "sourcePageUrl": null,
              "sourceAssetUrl": null,
              "sourceName": null,
              "verifiedAt": null,
              "capturedAt": null,
              "capturedAtOffsetMinutes": null,
              "captureLocation": null,
              "capturePlaceName": null,
              "captureDeviceLabel": null,
              "capturedByPartyId": null,
              "provenanceEvidence": null,
              "sourceEvidence": null,
              "fieldFromAFutureServer": {"nested": true}
            }
            """
        let ordinary = try JSONDecoder.cubby().decode([String: JSONValue].self, from: Data(body.utf8))
        let payload = FieldEnvelopeFixture.row(
            ordinary,
            fields: [
                "representations": FieldEnvelopeFixture.envelope(result: FieldEnvelopeFixture.missing),
                "url": FieldEnvelopeFixture.envelope(
                    result: FieldEnvelopeFixture.live(
                        FieldEnvelopeFixture.decision(
                            "https://example.test/i/4K7M", provenance: ["kind": "computed"]))),
                "capturedByName": FieldEnvelopeFixture.envelope(
                    result: FieldEnvelopeFixture.live(
                        FieldEnvelopeFixture.emptyDecision("unset", provenance: ["kind": "computed"]))),
                "sightings": FieldEnvelopeFixture.envelope(result: FieldEnvelopeFixture.missing),
                "provenanceEvidenceLabel": FieldEnvelopeFixture.envelope(
                    result: FieldEnvelopeFixture.missing),
            ])
        let image = try JSONDecoder.cubby().decode(ImageOut.self, from: JSONEncoder().encode(payload))
        #expect(image.filename == "photo.jpeg")
        #expect(image.width == nil)
    }
}
