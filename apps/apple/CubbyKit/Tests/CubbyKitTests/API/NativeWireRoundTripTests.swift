import CubbyAPI
import CubbyAPISupport
import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto

@Suite("Native wire codec round-trip corpus")
struct NativeWireRoundTripTests {
    @Test("single-case const discriminators default to their wire literal on input models")
    func singleConstInputDefaultsEncodeExactLiterals() throws {
        let move = InventoryReceiveExpenseInputAction.move(.init(entryId: InventoryEntryCode("INV-4K7M")))
        let moveJSON = try JSONValue(encoding: move)
        #expect(moveJSON["kind"] == "move")
        #expect(moveJSON["entryId"] == "INV-4K7M")

        let verify = InventorySessionResolution.verify(
            .init(inventoryEntryId: InventoryEntryCode("INV-4K7M")))
        let verifyJSON = try JSONValue(encoding: verify)
        #expect(verifyJSON["kind"] == "verify")
        #expect(verifyJSON["inventoryEntryId"] == "INV-4K7M")

        let message = IngestMessageInput(
            channel: "sms",
            sender: "+15550100",
            content: "Synthetic receipt",
            receivedAt: Date(timeIntervalSince1970: 1_700_000_000),
            hint: .auto)
        let messageJSON = try JSONValue(encoding: message)
        #expect(messageJSON["channel"] == "sms")
        #expect(messageJSON["sender"] == "+15550100")

        let doc = InitiateDocumentUpload(filename: "receipt.pdf", size: 512)
        let docJSON = try JSONValue(encoding: doc)
        #expect(docJSON["contentType"] == "application/pdf")
        #expect(docJSON["folder"] == nil)

        let hello = ImageProcessingHello.companion(
            deviceID: UUID(uuidString: "00000000-0000-4000-8000-000000000099")!,
            deviceName: "Synthetic Mac",
            foreground: true,
            imageDescriptionAvailable: true,
            automaticWork: false)
        let helloJSON = try JSONValue(encoding: hello)
        #expect(helloJSON["protocolVersion"] == 1)
        #expect(helloJSON["type"] == "hello")
    }

    @Test("persisted input records marked nativeCodable round-trip through JSON")
    func persistedInputsRoundTrip() throws {
        let createRun = PhotoImportCreateRunInput(
            notes: "Synthetic batch",
            processor: .cubby,
            clientBatchId: "00000000-0000-4000-8000-000000000010",
            imageCount: 3)
        let createRunWire = try JSONValue(encoding: createRun)
        let decodedRun: PhotoImportCreateRunInput = try createRunWire.decoded()
        #expect(decodedRun == createRun)
        #expect(Set([createRun, decodedRun]).count == 1)

        let result = ImageProcessingResult(
            jobId: "00000000-0000-4000-8000-000000000011",
            attemptId: "00000000-0000-4000-8000-000000000012",
            completedAt: Date(timeIntervalSince1970: 1_700_000_000),
            outcome: .failed(.init(kind: .describeImage, retryable: true, reason: "Synthetic error")))
        let resultWire = try JSONValue(encoding: result)
        #expect(resultWire["outcome"]?["status"] == "failed")
        let decodedResult: ImageProcessingResult = try resultWire.decoded()
        #expect(decodedResult == result)
    }

    @Test("KeyedDecodingContainer and KeyedEncodingContainer WireKey helpers preserve 3-state semantics")
    func wireKeyHelpersPreservePresenceAndNullability() throws {
        struct Sample: Codable, Equatable, Sendable {
            var required: String
            var optionalNonNull: Int?
            var optionalNullable: NativeField<String?>

            init(
                required: String,
                optionalNonNull: Int? = nil,
                optionalNullable: NativeField<String?> = .absent
            ) {
                self.required = required
                self.optionalNonNull = optionalNonNull
                self.optionalNullable = optionalNullable
            }

            init(from decoder: any Decoder) throws {
                let container = try decoder.container(keyedBy: WireKey.self)
                self.required = try container.decode(String.self, forKey: "required")
                self.optionalNonNull = try container.decodeOptional(Int.self, forKey: "optionalNonNull")
                self.optionalNullable = try container.decodeField(String?.self, forKey: "optionalNullable")
            }

            func encode(to encoder: any Encoder) throws {
                var container = encoder.container(keyedBy: WireKey.self)
                try container.encode(self.required, forKey: "required")
                try container.encodeOptional(self.optionalNonNull, forKey: "optionalNonNull")
                try container.encodeField(self.optionalNullable, forKey: "optionalNullable")
            }
        }

        let absent = Sample(required: "a")
        let absentWire = try JSONValue(encoding: absent)
        #expect(absentWire == ["required": "a"])
        #expect(try absentWire.decoded() == absent)

        let explicitNull = Sample(required: "b", optionalNonNull: 7, optionalNullable: .value(nil))
        let nullWire = try JSONValue(encoding: explicitNull)
        #expect(nullWire == ["required": "b", "optionalNonNull": 7, "optionalNullable": .null])
        #expect(try nullWire.decoded() == explicitNull)

        let presentValue = Sample(required: "c", optionalNullable: .value("hi"))
        let valueWire = try JSONValue(encoding: presentValue)
        #expect(valueWire == ["required": "c", "optionalNullable": "hi"])
        #expect(try valueWire.decoded() == presentValue)

        let badNull: JSONValue = ["required": "d", "optionalNonNull": .null]
        #expect(throws: DecodingError.self) {
            let _: Sample = try badNull.decoded()
        }
    }
}
