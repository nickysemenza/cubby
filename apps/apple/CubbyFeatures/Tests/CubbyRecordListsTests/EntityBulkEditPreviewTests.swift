import CubbyKit
import CubbyTestSupport
import Foundation
import Testing

@testable import CubbyRecordLists

private typealias Envelope = FieldEnvelopeFixture

@MainActor
struct EntityBulkEditPreviewTests {
    private static func decodeField(_ json: String) throws -> FieldDescriptor {
        try JSONDecoder().decode(FieldDescriptor.self, from: Data(json.utf8))
    }

    private static func resettableEnumField() throws -> FieldDescriptor {
        try decodeField(
            """
            {"key":"itemizationExpectation","label":"Receipt expectation","icon":"choice","kind":"enum","nullable":true,"controlKind":"select","controlOptions":[{"value":"required","label":"Expected"},{"value":"not_expected","label":"Not expected"}],"resolution":{"reset":{"itemizationExpectation":null},"none":null,"redundancy":"eligible"},"inCreate":true,"requiredOnCreate":false,"inUpdate":true,"showInList":true,"showInDetail":true,"listHidden":false,"mobileInteractive":false}
            """
        )
    }

    private static func companionResetField() throws -> FieldDescriptor {
        try decodeField(
            """
            {"key":"assigneeId","label":"Assignee","icon":"person","kind":"identifier","nullable":true,"reference":{"entity":"ledgerParty","multiple":false},"controlKind":"specialized","resolution":{"reset":{"assigneeMode":"inherit","assigneeId":null},"none":{"assigneeMode":"explicit","assigneeId":null},"redundancy":"eligible"},"inCreate":true,"requiredOnCreate":false,"inUpdate":true,"showInList":true,"showInDetail":true,"listHidden":false,"mobileInteractive":false}
            """
        )
    }

    private static func row(id: String, title: String, raw: JSONValue) -> EntityRow {
        EntityRow(id: id, title: title, subtitle: nil, imageURL: nil, raw: raw)
    }

    private static func envelopeRaw(
        id: String, title: String, fieldKey: String, assignment: JSONValue = Envelope.value("required"),
        canSetNone: Bool = false, reset: JSONValue = ["kind": "unavailable"],
        result: JSONValue = Envelope.live(Envelope.decision("required", provenance: Envelope.own))
    ) -> JSONValue {
        Envelope.row(
            ["id": .string(id), "name": .string(title)],
            fields: [
                fieldKey: Envelope.envelope(
                    assignment: assignment, controls: Envelope.editable(canSetNone: canSetNone, reset: reset),
                    result: result)
            ])
    }

    private static let inheritedLive = Envelope.live(
        Envelope.decision(
            "not_expected", provenance: Envelope.inherited("vendor", "VND-AAAA", "Example Vendor")))

    @Test func detectsResetVsExplicitNoneAndPlainClear() throws {
        let enumField = try Self.resettableEnumField()
        #expect(EntityBulkEditPreview.isReset(field: enumField, body: ["itemizationExpectation": .null]))
        #expect(
            !EntityBulkEditPreview.isReset(
                field: enumField, body: ["itemizationExpectation": "required"]))
        #expect(!EntityBulkEditPreview.isReset(field: enumField, body: [:]))

        let companion = try Self.companionResetField()
        #expect(
            EntityBulkEditPreview.isReset(
                field: companion, body: ["assigneeMode": "inherit", "assigneeId": .null]))
        #expect(EntityBulkEditPreview.isReset(field: companion, body: ["assigneeMode": "inherit"]))
        #expect(
            !EntityBulkEditPreview.isReset(
                field: companion, body: ["assigneeMode": "explicit", "assigneeId": .null]))
        #expect(
            !EntityBulkEditPreview.isReset(
                field: companion, body: ["assigneeMode": "explicit", "assigneeId": "LPY-AAAA"]))

        let plain = try Self.decodeField(
            """
            {"key":"notes","label":"Notes","icon":"note","kind":"text","nullable":true,"controlKind":"textarea","inCreate":true,"requiredOnCreate":false,"inUpdate":true,"showInList":true,"showInDetail":true,"listHidden":false,"mobileInteractive":false}
            """
        )
        #expect(!EntityBulkEditPreview.isReset(field: plain, body: ["notes": .null]))
    }

    @Test func resetPreviewShowsReadyInheritedAndStaleFallbacks() throws {
        let field = try Self.resettableEnumField()

        let liveRow = Self.row(
            id: "PUR-AAAA",
            title: "Sample Order A",
            raw: Self.envelopeRaw(
                id: "PUR-AAAA",
                title: "Sample Order A",
                fieldKey: field.key,
                reset: Envelope.resetReady(Self.inheritedLive)
            )
        )

        let staleRow = Self.row(
            id: "PUR-BBBB",
            title: "Sample Order B",
            raw: Self.envelopeRaw(
                id: "PUR-BBBB",
                title: "Sample Order B",
                fieldKey: field.key,
                reset: Envelope.resetReady(
                    Envelope.cached(
                        Envelope.decision(
                            "not_expected",
                            provenance: [
                                "kind": "default",
                                "source": [
                                    "entityKind": "vendor",
                                    "entityId": "VND-BBBB",
                                    "name": "Default Policy",
                                ],
                            ]), freshness: "stale"))
            )
        )

        let alreadyInherited = Self.row(
            id: "PUR-CCCC",
            title: "Sample Order C",
            raw: Self.envelopeRaw(
                id: "PUR-CCCC",
                title: "Sample Order C",
                fieldKey: field.key,
                assignment: Envelope.inherit,
                result: Self.inheritedLive
            )
        )

        let items = EntityBulkEditPreview.items(
            field, body: ["itemizationExpectation": .null],
            ids: [liveRow.id, staleRow.id, alreadyInherited.id],
            of: EntityCatalog[.purchase],
            rows: [
                liveRow.id: liveRow,
                staleRow.id: staleRow,
                alreadyInherited.id: alreadyInherited,
            ],
            pickedTitles: [:])
        #expect(items.count == 3)

        #expect(items[0].effect == .changed)
        #expect(items[0].from == "Expected")
        #expect(items[0].to == "Not expected (from Example Vendor)")

        #expect(items[1].effect == .changed)
        #expect(items[1].to == "Not expected (from Default Policy, out of date)")

        #expect(items[2].effect == .unchanged)
    }

    @Test func resetPreviewReportsUnknownWhenFallbackUnavailable() throws {
        let field = try Self.resettableEnumField()

        let notLoaded = Self.row(
            id: "PUR-1111",
            title: "Not Loaded",
            raw: Self.envelopeRaw(
                id: "PUR-1111",
                title: "Not Loaded",
                fieldKey: field.key,
                reset: Envelope.resetNotLoaded
            )
        )

        let missingResult = Self.row(
            id: "PUR-2222",
            title: "Missing Preview",
            raw: Self.envelopeRaw(
                id: "PUR-2222",
                title: "Missing Preview",
                fieldKey: field.key,
                reset: Envelope.resetReady(Envelope.missing)
            )
        )

        let unsupportedPreview = Self.row(
            id: "PUR-3333",
            title: "Unsupported Preview",
            raw: Self.envelopeRaw(
                id: "PUR-3333",
                title: "Unsupported Preview",
                fieldKey: field.key,
                reset: [
                    "kind": "available",
                    "preview": ["kind": "future_kind"],
                ]
            )
        )

        let plainRow = Self.row(
            id: "PUR-4444",
            title: "Plain Row",
            raw: [
                "id": "PUR-4444",
                "name": "Plain Row",
                "itemizationExpectation": "required",
            ]
        )

        let items = EntityBulkEditPreview.items(
            field, body: ["itemizationExpectation": .null],
            ids: [notLoaded.id, missingResult.id, unsupportedPreview.id, plainRow.id],
            of: EntityCatalog[.purchase],
            rows: [
                notLoaded.id: notLoaded,
                missingResult.id: missingResult,
                unsupportedPreview.id: unsupportedPreview,
                plainRow.id: plainRow,
            ],
            pickedTitles: [:])
        #expect(items.count == 4)

        for item in items {
            #expect(item.effect == .unknownFallback)
            #expect(item.from == "Expected")
            #expect(item.to.hasPrefix(FieldEnvelopePresentation.resetLabel))
            #expect(!item.to.contains("Not set"))
        }
        #expect(items[0].to.contains("Fallback unknown (not loaded)"))
        #expect(items[1].to.contains(FieldEnvelope.missingLabel))
        #expect(items[2].to.contains("Unsupported preview: future_kind"))
        #expect(items[3].to.contains("Fallback unknown"))
    }

    @Test func resetPreviewUsesEntityLabelInsteadOfRawSourceIDWhenUntitled() throws {
        let field = try Self.resettableEnumField()

        let knownUntitled = Self.row(
            id: "PUR-5555",
            title: "Known Entity Source",
            raw: Self.envelopeRaw(
                id: "PUR-5555",
                title: "Known Entity Source",
                fieldKey: field.key,
                reset: Envelope.resetReady(
                    Envelope.live(
                        Envelope.decision(
                            "not_expected", provenance: Envelope.inherited("vendor", "VND-9999"))))
            )
        )

        let unknownUntitled = Self.row(
            id: "PUR-6666",
            title: "Unknown Entity Source",
            raw: Self.envelopeRaw(
                id: "PUR-6666",
                title: "Unknown Entity Source",
                fieldKey: field.key,
                reset: [
                    "kind": "available",
                    "preview": [
                        "kind": "ready",
                        "result": [
                            "kind": "live",
                            "decision": [
                                "outcome": ["kind": "value", "value": "not_expected"],
                                "provenance": [
                                    "kind": "default",
                                    "source": [
                                        "entityKind": "future_source",
                                        "entityId": "FUT-9999",
                                        "name": "",
                                    ],
                                ],
                            ],
                        ],
                    ],
                ]
            )
        )

        let items = EntityBulkEditPreview.items(
            field, body: ["itemizationExpectation": .null],
            ids: [knownUntitled.id, unknownUntitled.id],
            of: EntityCatalog[.purchase],
            rows: [
                knownUntitled.id: knownUntitled,
                unknownUntitled.id: unknownUntitled,
            ],
            pickedTitles: [:])
        #expect(items.count == 2)
        #expect(items[0].effect == .changed)
        #expect(items[0].to == "Not expected (from Linked vendor)")
        #expect(!items[0].to.contains("VND-9999"))
        #expect(items[1].effect == .changed)
        #expect(items[1].to == "Not expected (from another record)")
        #expect(!items[1].to.contains("FUT-9999"))
    }

    @Test func referenceIDsIncludeResetPreviewTargets() throws {
        let field = try Self.companionResetField()

        let taskRow = Self.row(
            id: "TSK-AAAA",
            title: "Sample Task",
            raw: Self.envelopeRaw(
                id: "TSK-AAAA",
                title: "Sample Task",
                fieldKey: field.key,
                assignment: Envelope.value("LPY-AAAA"),
                canSetNone: true,
                reset: Envelope.resetReady(
                    Envelope.live(
                        Envelope.decision(
                            "LPY-BBBB",
                            provenance: Envelope.inherited("project", "PRJ-AAAA", "Example Project")))),
                result: [
                    "kind": "live",
                    "decision": [
                        "outcome": ["kind": "value", "value": "LPY-AAAA"],
                        "provenance": ["kind": "own", "ownership": ["kind": "record"]],
                    ],
                ]
            )
        )

        let ids = EntityBulkEditPreview.referenceIDs(
            field, body: ["assigneeMode": "inherit", "assigneeId": .null],
            rows: [taskRow.id: taskRow])
        #expect(ids.contains("LPY-AAAA"))
        #expect(ids.contains("LPY-BBBB"))
    }
}
