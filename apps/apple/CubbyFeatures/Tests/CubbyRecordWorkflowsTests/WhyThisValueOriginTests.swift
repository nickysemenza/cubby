import CubbyAPI
import CubbyKit
import Foundation
import Testing

@testable import CubbyRecordWorkflows

@MainActor
struct WhyThisValueOriginTests {
    private static func decodeOrigin(
        holder: String,
        apply: String,
        fillOnly: Bool = false,
        released: Bool = false,
        at: JSONValue = .null,
        confidence: JSONValue = .null,
        keptAt: JSONValue = .null,
        writer: JSONValue = .null,
        guess: JSONValue = .null
    ) throws -> FieldOrigin {
        try JSONValue.object([
            "holder": .string(holder),
            "at": at,
            "confidence": confidence,
            "keptAt": keptAt,
            "writer": writer,
            "released": .bool(released),
            "apply": .string(apply),
            "fillOnly": .bool(fillOnly),
            "guess": guess,
        ]).decoded(FieldOrigin.self)
    }

    private static func savedEnvelope(_ value: JSONValue = .string("SPC-1")) throws -> FieldEnvelope {
        try #require(
            FieldEnvelope(
                .object([
                    "current": .object([
                        "assignment": .object([
                            "kind": .string("value"),
                            "value": value,
                            "ownership": .object(["kind": .string("record")]),
                        ]),
                        "controls": .object([
                            "kind": .string("editable"),
                            "canSetNone": .bool(true),
                            "canConfirm": .bool(false),
                            "reset": .object(["kind": .string("unavailable")]),
                        ]),
                    ]),
                    "result": .object([
                        "kind": .string("live"),
                        "decision": .object([
                            "outcome": .object([
                                "kind": .string("value"),
                                "value": value,
                            ]),
                            "provenance": .object([
                                "kind": .string("own"),
                                "ownership": .object(["kind": .string("record")]),
                            ]),
                        ]),
                    ]),
                ])))
    }

    private static func emptyEnvelope() throws -> FieldEnvelope {
        try #require(
            FieldEnvelope(
                .object([
                    "current": .object([
                        "assignment": .null,
                        "controls": .object([
                            "kind": .string("editable"),
                            "canSetNone": .bool(false),
                            "canConfirm": .bool(false),
                            "reset": .object(["kind": .string("unavailable")]),
                        ]),
                    ]),
                    "result": .object([
                        "kind": .string("live"),
                        "decision": .object([
                            "outcome": .object([
                                "kind": .string("empty"),
                                "reason": .string("unset"),
                            ]),
                            "provenance": .null,
                        ]),
                    ]),
                ])))
    }

    private static func decodeStagePatch(_ json: String) throws -> StagePatchAction {
        try JSONDecoder().decode(StagePatchAction.self, from: Data(json.utf8))
    }

    @Test func stagePatchActionsMapOnlyToEditorStagingRequestsNeverDirectMutations() throws {
        let useInherited = try Self.decodeStagePatch(
            """
            {"kind":"stagePatch","field":"spendingCategoryId","mode":"useInherited","label":"Let Cubby decide"}
            """)
        let keepValue = try Self.decodeStagePatch(
            """
            {"kind":"stagePatch","field":"spendingCategoryId","mode":"keepValue","label":"Keep this value"}
            """)
        let setNone = try Self.decodeStagePatch(
            """
            {"kind":"stagePatch","field":"spendingCategoryId","mode":"setNone","label":"Set to None","destructive":true}
            """)
        let setValue = try Self.decodeStagePatch(
            """
            {"kind":"stagePatch","field":"spendingCategoryId","mode":"setValue","value":"SPC-9A1B","label":"Use Groceries"}
            """)
        let promptSetValue = try Self.decodeStagePatch(
            """
            {"kind":"stagePatch","field":"spendingCategoryId","mode":"setValue","label":"Set value…"}
            """)
        let unknown = try Self.decodeStagePatch(
            """
            {"kind":"stagePatch","field":"spendingCategoryId","mode":"future_mode","label":"Future"}
            """)

        for action in [useInherited, keepValue, setNone, setValue, promptSetValue] {
            let request = try #require(WhyThisValueView.editorRequest(for: action))
            #expect(request.initialField == "spendingCategoryId")
            #expect(request.stagePatch == action)
            #expect(request.action == nil)
        }
        #expect(WhyThisValueView.editorRequest(for: unknown) == nil)
    }

    @Test func authorityChoicesBlockReviewOnlyUnknownProductAndUnsavedFields() throws {
        let saved = try Self.savedEnvelope()
        let empty = try Self.emptyEnvelope()

        let reviewCubby = try Self.decodeOrigin(holder: "cubby", apply: "review")
        let reviewPerson = try Self.decodeOrigin(holder: "person", apply: "review")
        let unknownCubby = try Self.decodeOrigin(holder: "cubby", apply: "future_policy")
        let autoCubby = try Self.decodeOrigin(holder: "cubby", apply: "auto")
        let releasedCubby = try Self.decodeOrigin(holder: "cubby", apply: "auto", released: true)
        let autoPerson = try Self.decodeOrigin(holder: "person", apply: "auto")
        let fillOnlyPerson = try Self.decodeOrigin(holder: "person", apply: "auto", fillOnly: true)

        let choices = { WhyThisValueView.authorityChoices(for: $0, entity: $1, envelope: $2) }
        #expect(choices(reviewCubby, .expense, saved).isEmpty)
        #expect(choices(reviewPerson, .expense, saved).isEmpty)
        #expect(choices(unknownCubby, .expense, saved).isEmpty)
        #expect(choices(autoCubby, .product, saved).isEmpty)
        #expect(choices(autoCubby, .expense, empty).isEmpty)
        #expect(choices(autoCubby, .expense, saved) == [.keep, .clear])
        #expect(choices(releasedCubby, .expense, saved) == [.keep])
        #expect(choices(autoPerson, .expense, saved) == [.release])
        #expect(choices(fillOnlyPerson, .expense, saved).isEmpty)
    }

    private static func decodeExplanation(_ json: String) throws -> FieldExplanationOutput {
        try JSONDecoder.cubby().decode(FieldExplanationOutput.self, from: Data(json.utf8))
    }

    @Test func blockSupplementPreservesNonAllocationSourcesAndMultiBranchContributorsWhenBlocksPresent()
        throws
    {
        let multiBranch = try Self.decodeExplanation(
            """
            {
              "subject": {"entityKind": "purchase", "entityId": "PUR-1001"},
              "field": "spendingCategoryId",
              "label": "Spending category",
              "envelope": {
                "current": {
                  "assignment": null,
                  "controls": {"kind": "readonly", "reason": "computed"}
                },
                "result": {
                  "kind": "live",
                  "decision": {
                    "outcome": {"kind": "empty", "reason": "mixed"},
                    "provenance": {"kind": "allocated"}
                  }
                }
              },
              "evaluatedAt": "2026-06-01T12:00:00.000Z",
              "rule": {"id": "purchase.category", "revision": 1, "description": "Aggregates expense shares."},
              "sources": [
                {
                  "label": "Category share",
                  "value": {"amount": 24.5, "basis": "1 expense"},
                  "entity": {"entityKind": "spendingCategory", "entityId": "SPC-1001"}
                },
                {
                  "label": "Unclassified share",
                  "value": {"amount": 5.5, "incomplete": true},
                  "entity": null
                },
                {
                  "label": "Order receipt",
                  "value": "PUR-1001",
                  "entity": {"entityKind": "purchase", "entityId": "PUR-1001"}
                }
              ],
              "resolutionEvidence": {
                "chain": {"kind": "records", "key": "chain", "title": "Priority", "rows": [], "empty": ""},
                "fallbackSource": null,
                "outcome": "mixed",
                "contributors": [
                  {
                    "chain": {
                      "kind": "records",
                      "key": "branch-1",
                      "title": "Line 1",
                      "rows": [{"entity": "expense", "id": "EXP-1001", "title": "Expense 1", "trailing": null, "lines": []}],
                      "empty": ""
                    }
                  }
                ]
              },
              "truncated": false,
              "blocks": [
                {
                  "kind": "stats",
                  "title": "Effective result",
                  "figures": [{"id": "effectiveValue", "label": "Spending category", "value": null, "format": "text", "text": "Mixed"}]
                },
                {
                  "kind": "records",
                  "key": "allocation-shares",
                  "title": "Allocation shares",
                  "rows": [{"entity": "spendingCategory", "id": "SPC-1001", "title": "Groceries", "trailing": null, "lines": []}],
                  "empty": ""
                }
              ],
              "actions": []
            }
            """)
        let blocks = try #require(multiBranch.blocks)
        let supplement = WhyThisValueView.blockSupplement(
            for: multiBranch, blocks: blocks, envelope: FieldEnvelope(multiBranch.envelope))
        #expect(!supplement.showsPublishedEvidenceDisclosure)
        #expect(supplement.sources.map(\.label) == ["Order receipt"])
        #expect(supplement.evidence?.contributors?.count == 1)
        #expect(supplement.includesPrimaryChain)

        // When blocks already include the primary chain and there are also contributors,
        // keep contributors visible without duplicating the primary chain.
        let chainAndContributors = try Self.decodeExplanation(
            """
            {
              "subject": {"entityKind": "product", "entityId": "PRD-1001"},
              "field": "ownerLedgerPartyId",
              "label": "Owner",
              "envelope": {
                "current": {
                  "assignment": {"kind": "inherit"},
                  "controls": {"kind": "editable", "canSetNone": false, "canConfirm": false, "reset": {"kind": "unavailable"}}
                },
                "result": {
                  "kind": "live",
                  "decision": {
                    "outcome": {"kind": "value", "value": "LPY-1001"},
                    "provenance": {"kind": "inherited", "source": {"entityKind": "purchase", "entityId": "PUR-1001"}}
                  }
                }
              },
              "evaluatedAt": "2026-06-01T12:00:00.000Z",
              "rule": {"id": "product.owner", "revision": 1, "description": "Resolves owner."},
              "sources": [],
              "resolutionEvidence": {
                "chain": {
                  "kind": "records",
                  "key": "chain",
                  "title": "All sources in priority order",
                  "rows": [{"entity": "purchase", "id": "PUR-1001", "title": "Purchase", "trailing": null, "lines": []}],
                  "empty": ""
                },
                "fallbackSource": null,
                "contributors": [
                  {
                    "chain": {
                      "kind": "records",
                      "key": "branch-1",
                      "title": "Inventory 1",
                      "rows": [{"entity": "inventory", "id": "INV-1001", "title": "Entry 1", "trailing": null, "lines": []}],
                      "empty": ""
                    }
                  }
                ]
              },
              "truncated": false,
              "blocks": [
                {
                  "kind": "records",
                  "key": "chain",
                  "title": "All sources in priority order",
                  "rows": [{"entity": "purchase", "id": "PUR-1001", "title": "Purchase", "trailing": null, "lines": []}],
                  "empty": ""
                }
              ],
              "actions": []
            }
            """)
        let chainSupplement = WhyThisValueView.blockSupplement(
            for: chainAndContributors, blocks: try #require(chainAndContributors.blocks),
            envelope: FieldEnvelope(chainAndContributors.envelope))
        #expect(chainSupplement.evidence?.contributors?.count == 1)
        #expect(!chainSupplement.includesPrimaryChain)
    }

    @Test func blockSupplementPreservesPublishedEvidenceDisclosureForQualityBreakdownWhenBlocksPresent()
        throws
    {
        let quality = try Self.decodeExplanation(
            """
            {
              "subject": {"entityKind": "product", "entityId": "PRD-1001"},
              "field": "dataQuality",
              "label": "Data quality",
              "envelope": {
                "current": {
                  "assignment": null,
                  "controls": {"kind": "readonly", "reason": "computed"}
                },
                "result": {
                  "kind": "live",
                  "decision": {
                    "outcome": {"kind": "value", "value": "good"},
                    "provenance": {"kind": "computed"}
                  }
                }
              },
              "evaluatedAt": "2026-06-01T12:00:00.000Z",
              "qualityBreakdown": {
                "passed": 2,
                "missing": 0,
                "exempt": 0,
                "score": 100,
                "status": "good",
                "weightedScore": 100,
                "scoreCap": null,
                "earnedWeight": 2,
                "totalWeight": 2,
                "expectedWeight": 2,
                "satisfiedWeight": 2,
                "summary": "All checks passed.",
                "checks": []
              },
              "rule": {"id": "product.dataQuality", "revision": 1, "description": "Scores completeness."},
              "sources": [
                {
                  "label": "Published snapshot",
                  "value": "PRD-1001",
                  "entity": {"entityKind": "product", "entityId": "PRD-1001"}
                }
              ],
              "resolutionEvidence": null,
              "truncated": false,
              "blocks": [
                {
                  "kind": "stats",
                  "title": "Quality checks",
                  "figures": [{"id": "score", "label": "Score", "value": 100, "format": "count", "text": "100"}]
                }
              ],
              "actions": []
            }
            """)
        let supplement = WhyThisValueView.blockSupplement(
            for: quality, blocks: try #require(quality.blocks),
            envelope: FieldEnvelope(quality.envelope))
        #expect(supplement.showsPublishedEvidenceDisclosure)
        #expect(supplement.sources.map(\.label) == ["Published snapshot"])
    }

    @Test func authorityChoicesSuppressDuplicateReleaseWhenResetIsAvailable() throws {
        let resettable = try #require(
            FieldEnvelope(
                .object([
                    "current": .object([
                        "assignment": .object([
                            "kind": .string("value"),
                            "value": .string("plumbing"),
                            "ownership": .object(["kind": .string("record")]),
                        ]),
                        "controls": .object([
                            "kind": .string("editable"),
                            "canSetNone": .bool(false),
                            "canConfirm": .bool(false),
                            "reset": .object([
                                "kind": .string("available"),
                                "preview": .object(["kind": .string("not_loaded")]),
                            ]),
                        ]),
                    ]),
                    "result": .object([
                        "kind": .string("live"),
                        "decision": .object([
                            "outcome": .object([
                                "kind": .string("value"),
                                "value": .string("plumbing"),
                            ]),
                            "provenance": .object([
                                "kind": .string("own"),
                                "ownership": .object(["kind": .string("record")]),
                            ]),
                        ]),
                    ]),
                ])))
        let autoPerson = try Self.decodeOrigin(holder: "person", apply: "auto")
        #expect(
            WhyThisValueView.authorityChoices(for: autoPerson, entity: .expense, envelope: resettable).isEmpty
        )
    }
}
