import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto
@testable import CubbyKitWorkflows

@Suite("Direct native codecs")
struct NativeCodecTests {
    @Test(arguments: [false, true])
    func imageURLsUseCanonicalRepresentationSnapshots(cached: Bool) throws {
        let missing: JSONValue = [
            "current": ["assignment": .null, "controls": ["kind": "readonly", "reason": "computed"]],
            "result": ["kind": "missing"],
        ]
        var representation = try #require(missing.objectValue)
        var result: [String: JSONValue] = [
            "kind": .string(cached ? "cached" : "live"),
            "decision": [
                "outcome": [
                    "kind": "value",
                    "value": [
                        "original": "https://example.com/original.png",
                        "preferred": "https://example.com/transparent.png",
                        "transparent": "https://example.com/transparent.png", "preferredKind": "transparent",
                    ],
                ], "provenance": ["kind": "computed"],
            ],
        ]
        if cached {
            result["computedAt"] = "2026-10-01T00:00:00Z"
            result["freshness"] = "stale"
        }
        representation["result"] = .object(result)
        var fields = Dictionary(
            uniqueKeysWithValues: [
                "representations", "url", "capturedByName", "sightings", "provenanceEvidenceLabel",
                "dataQuality", "displayImages",
            ].map { ($0, missing) })
        fields["representations"] = .object(representation)
        var row = Dictionary(
            uniqueKeysWithValues: [
                "width", "height", "detectedContentType", "sha256", "renderStatus", "storageStatus",
                "sourcePageUrl", "sourceAssetUrl", "sourceName", "verifiedAt", "capturedAt",
                "capturedAtOffsetMinutes", "captureLocation", "capturePlaceName", "captureDeviceLabel",
                "capturedByPartyId", "provenanceEvidence", "sourceEvidence",
            ].map { ($0, JSONValue.null) })
        row.merge(
            [
                "id": "IMG-2345", "key": "synthetic-image", "filename": "synthetic.png", "size": 1,
                "contentType": "image/png", "status": "UPLOADED", "source": "upload",
                "useOriginal": false, "captureAttribution": "none", "associations": [], "attachments": [],
                "createdAt": "2026-10-01T00:00:00Z",
                "updatedAt": "2026-10-01T00:00:00Z",
                "fields": .object(fields),
            ], uniquingKeysWith: { _, next in next })
        let image: ImageDetailOut = try JSONValue.object(row).decoded()
        #expect(image.imageURL?.absoluteString == "https://example.com/transparent.png")
        #expect(image.originalImageURL?.absoluteString == "https://example.com/original.png")
        #expect(image.transparentImageURL?.absoluteString == "https://example.com/transparent.png")
    }

    @Test func recursiveLocationParentsRoundTripWithValueSemantics() throws {
        let missing: JSONValue = [
            "current": ["assignment": .null, "controls": ["kind": "readonly", "reason": "computed"]],
            "result": ["kind": "missing"],
        ]
        let fields = JSONValue.object(
            Dictionary(
                uniqueKeysWithValues: [
                    "tags", "type", "product", "aiDescription", "images", "valuationLabel", "valuation",
                    "dataQuality", "dataGaps", "displayImages",
                ].map { ($0, missing) }))
        func node(_ id: String, _ name: String, parent: JSONValue? = nil) -> [String: JSONValue] {
            var row: [String: JSONValue] = [
                "id": .string(id), "name": .string(name), "aliases": [], "notes": .null,
                "lastBulkInventory": .null, "createdAt": "2026-10-01T00:00:00.000Z",
                "updatedAt": "2026-10-01T00:00:00.000Z", "fields": fields, "children": [],
            ]
            if let parent { row["parent"] = parent }
            return row
        }
        let ancestor = JSONValue.object(node("LOC-2345", "Synthetic ancestor"))
        let parent = JSONValue.object(node("LOC-3456", "Synthetic parent", parent: ancestor))
        var root = node("LOC-4567", "Synthetic location", parent: parent)
        root["attachments"] = []
        root["children"] = [.object(node("LOC-5678", "Synthetic child"))]
        let original: LocationDetailOut = try JSONValue.object(root).decoded()
        #expect(original.parent?.parent?.name == "Synthetic ancestor")
        #expect(original.children?.first?.name == "Synthetic child")
        var changed = original
        changed.parent?.parent?.name = "Synthetic changed ancestor"
        #expect(original.parent?.parent?.name == "Synthetic ancestor")
        #expect(changed.parent?.parent?.name == "Synthetic changed ancestor")
        #expect(Set([original, changed]).count == 2)
    }

    @Test func retainedStatementSweepPreservesCollectionAndIntersectingScope() throws {
        let family: JSONValue = [
            "family": "statement_transaction", "importId": "TIM-2345",
            "accountIds": ["FAC-2345"], "since": "2026-05-01",
        ]
        let wire: JSONValue = ["families": [family]]
        let input: SweepStartInput = try wire.decoded()
        guard case .unrecognized(let retained) = try #require(input.families.first) else {
            Issue.record("Unknown sweep family was interpreted as a known family")
            return
        }
        #expect(retained == family)
    }

    @Test func propagatedImageTextRetainsReceiptAuthorityWithoutModelClaims() throws {
        let owner: JSONValue = [
            "kind": "correction",
            "effectId": "00000000-0000-4000-8000-000000000001",
            "sourceFeedbackId": "00000000-0000-4000-8000-000000000002",
            "sourceApplicationFeedbackId": "00000000-0000-4000-8000-000000000003",
            "sourceActorUserId": "synthetic-member",
            "targetSuggestionId": "00000000-0000-4000-8000-000000000004",
            "originalApplicationFeedbackId": .null,
            "priorCorrectionApplicationFeedbackId": .null,
        ]
        let raw: JSONValue = [
            "description": "Synthetic corrected image",
            "authority": "correction",
            "correction": owner,
            "analysis": .null,
            "claims": [],
            "missingReason": .null,
        ]
        let selected: SelectedImageDescriptionEvidence = try raw.decoded()
        #expect(selected.authority == .correction)
        #expect(selected.analysis == nil)
        #expect(selected.claims.isEmpty)
        let correction = try #require(selected.correction)
        #expect(correction.effectId == "00000000-0000-4000-8000-000000000001")
        #expect(correction.sourceApplicationFeedbackId == "00000000-0000-4000-8000-000000000003")
        #expect(correction.originalApplicationFeedbackId == nil)
        let confirmation: ImageDescriptionConfirmationOwner = try owner.decoded()
        guard case .correction(let decodedOwner) = confirmation else {
            Issue.record("Automatic image correction was interpreted as direct member confirmation")
            return
        }
        #expect(decodedOwner == correction)
    }

    @Test func optionalNullableRoundTripPreservesAllThreeStates() throws {
        let base: JSONValue = [
            "assetKey": "synthetic-asset", "sourceType": "userLibrary",
            "observedAt": "2026-01-01T00:00:00.000Z",
        ]
        let absent: ImageSightingReportFields = try base.decoded()
        #expect(absent.originalFilename == .absent)
        #expect(try JSONValue(encoding: absent)["originalFilename"] == nil)

        var null = try #require(base.objectValue)
        null["originalFilename"] = .null
        let cleared: ImageSightingReportFields = try JSONValue.object(null).decoded()
        #expect(cleared.originalFilename == .value(nil))
        #expect(try JSONValue(encoding: cleared)["originalFilename"] == .null)

        null["originalFilename"] = "synthetic.jpg"
        let value: ImageSightingReportFields = try JSONValue.object(null).decoded()
        #expect(value.originalFilename == .value("synthetic.jpg"))
        #expect(try JSONValue(encoding: value)["originalFilename"] == "synthetic.jpg")
    }

    @Test func nullableNamedAliasPreservesOmittedNullAndValue() throws {
        let base: JSONValue = [
            "assetKey": "synthetic-asset", "sourceType": "userLibrary",
            "observedAt": "2026-01-01T00:00:00.000Z",
        ]
        let absent: ImageSightingReportFields = try base.decoded()
        #expect(absent.cloudIdentifier == .absent)
        #expect(try JSONValue(encoding: absent)["cloudIdentifier"] == nil)
        var fields = try #require(base.objectValue)
        fields["cloudIdentifier"] = .null
        let cleared: ImageSightingReportFields = try JSONValue.object(fields).decoded()
        #expect(cleared.cloudIdentifier == .value(nil))
        #expect(try JSONValue(encoding: cleared)["cloudIdentifier"] == .null)
        fields["cloudIdentifier"] = "synthetic-cloud"
        let present: ImageSightingReportFields = try JSONValue.object(fields).decoded()
        #expect(present.cloudIdentifier == .value("synthetic-cloud"))
        #expect(try JSONValue(encoding: present)["cloudIdentifier"] == "synthetic-cloud")
    }

    @Test func optionalNonNullableRejectsExplicitNull() {
        let input: JSONValue = [
            "assetKey": "synthetic-asset", "sourceType": "userLibrary",
            "observedAt": "2026-01-01T00:00:00.000Z", "hasAdjustments": .null,
        ]
        #expect(throws: DecodingError.self) {
            let _: ImageSightingReportFields = try input.decoded()
        }
    }

    @Test func requiredNullableKeyMustBePresent() throws {
        let present: JSONValue = ["command": .null, "commands": [], "remotePaused": false]
        let output: PullCompanionImageProcessingOutput = try present.decoded()
        #expect(output.command == nil)
        do {
            let _: PullCompanionImageProcessingOutput = try JSONValue.object([
                "commands": [], "remotePaused": false,
            ])
            .decoded()
            Issue.record("Expected DecodingError.keyNotFound for missing command")
        } catch DecodingError.keyNotFound(let key, _) {
            #expect(key.stringValue == "command")
        }
    }

    @Test func futureCommandRetainsRawJSONAndCannotExecute() throws {
        let raw: JSONValue = ["kind": "future-command", "payload": ["revision": 2, "optional": .null]]
        let command: ImageProcessingCommand = try raw.decoded()
        guard case .unrecognized(let retained) = command else {
            Issue.record("Future command was interpreted as an existing command")
            return
        }
        #expect(retained == raw)
        #expect(throws: UnsupportedNativeResponse.self) {
            _ = try CompanionImageCommandMetadata(command)
        }
    }

    @Test func futureCommandRevisionIsRetainedAndCannotExecute() throws {
        let raw: JSONValue = [
            "kind": "describe_image", "jobId": "00000000-0000-4000-8000-000000000001",
            "attemptId": "00000000-0000-4000-8000-000000000002", "deadline": "2099-01-01T00:00:00.000Z",
            "source": [
                "url": "https://example.test/source.jpg",
                "sha256": .string(String(repeating: "a", count: 64)), "contentType": "image/jpeg",
            ],
            "promptRevision": 99, "resultSchemaRevision": 1,
        ]
        let command: ImageProcessingCommand = try raw.decoded()
        guard case .describeImage(let describe) = command else {
            Issue.record("A future describe_image revision was not decoded as describe_image")
            return
        }
        #expect(describe.promptRevision == 99)
        #expect(throws: UnsupportedNativeResponse.self) { _ = try CompanionImageCommandMetadata(command) }
    }

    @Test func malformedKnownCommandIsADecodingFailure() {
        #expect(throws: DecodingError.self) {
            let _: ImageProcessingCommand = try JSONValue.object(["kind": "subject_lift"]).decoded()
        }
    }

    @Test func malformedKnownBooleanTaggedVariantIsADecodingFailure() {
        #expect(throws: DecodingError.self) {
            let _: RenewCompanionImageProcessingOutput = try JSONValue.object([
                "ok": false, "error": "Synthetic failure",
            ]).decoded()
        }
    }

    @Test func generatedMutationPayloadsRequireEffectsAndIgnoreAdditions() throws {
        let data = Data(#"{"items":[],"sideEffects":{},"future":true}"#.utf8)
        let task = try JSONDecoder.cubby().decode(TaskBulkReorderOutput.self, from: data)
        let inventory = try JSONDecoder.cubby().decode(
            InventoryReconcileSessionOutput.self, from: data)
        #expect(task.items.isEmpty)
        #expect(inventory.items.isEmpty)
        #expect(throws: DecodingError.self) {
            _ = try JSONDecoder.cubby().decode(TaskBulkReorderOutput.self, from: Data(#"{"items":[]}"#.utf8))
        }
    }

    @Test func financialUnionRetainsFutureTagAndRejectsMalformedKnownTag() throws {
        let future: JSONValue = ["status": "future", "reason": "Synthetic reason", "extra": 1]
        let output: FinancialConvergenceResult = try future.decoded()
        guard case .unrecognized(let retained) = output else {
            Issue.record("Future financial result was interpreted as a known result")
            return
        }
        #expect(retained == future)
        #expect(throws: DecodingError.self) {
            let _: FinancialConvergenceResult = try JSONValue.object(["status": "applied"]).decoded()
        }
    }

    @Test func failedImageOutcomeDoesNotBecomeSkipped() throws {
        let raw: JSONValue = [
            "kind": "subject_lift", "status": "failed", "retryable": true, "reason": "Synthetic failure",
        ]
        let outcome: ImageProcessingResultOutcome = try raw.decoded()
        guard case .failed(let failure) = outcome else {
            Issue.record("Failed image outcome was interpreted as another outcome")
            return
        }
        #expect(failure.retryable)
        #expect(try JSONValue(encoding: outcome) == raw)
    }

    @Test func numericLiteralArraysRetainKnownAndFutureValues() throws {
        let values: [EntityGraphExploreInputDepth] = try JSONValue.array([1, 2, 4, 99]).decoded()
        #expect(values == [._1, ._2, ._4, .unrecognized(99)])
        #expect(try JSONValue(encoding: values) == .array([1, 2, 4, 99]))
    }

    @Test func futureEnumRetainsItsRawValue() throws {
        let value: DataCheck = try JSONValue.string("future-check").decoded()
        #expect(value.rawValue == "future-check")
        #expect(try JSONValue(encoding: value) == "future-check")
    }

    @Test func timestampsAcceptBothWireSpellingsAndEncodeMilliseconds() throws {
        let transcoder = LenientISO8601DateTranscoder()
        let fractional = try transcoder.decode("2026-01-01T00:00:00.000Z")
        #expect(try transcoder.decode("2026-01-01T00:00:00Z") == fractional)
        #expect(transcoder.encode(fractional) == "2026-01-01T00:00:00.000Z")
        for milliseconds in ["001", "010", "123", "280", "283", "999"] {
            let revision = "2026-10-24T05:34:23.\(milliseconds)Z"
            let decoded = try transcoder.decode(revision)
            #expect(transcoder.encode(decoded) == revision)
            #expect(try JSONValue(encoding: decoded) == .string(revision))
        }
    }
}
