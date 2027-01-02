import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

private typealias StructuredStub = StubURLProtocol<StructuredValueTests>

/// The structured-value editor's model: the manifest's `valueSchema` for every field a structured
/// renderer still edits natively, the read-payload round trip, the wire schema, and the server's
/// validation issues back onto positions inside a value. All data is synthetic.
@Suite("StructuredValue", .serialized)
@MainActor
struct StructuredValueTests {
    private static let structuredRenderers: Set<ControlRendererID> = [
        .externalIds, .labelNutrition, .sourceAliases, .sourceRefs, .unitMappings,
    ]

    private func schema(_ entity: EntityKey, _ field: String) throws -> ValueSchema {
        try #require(EntityCatalog[entity].field(field)?.valueSchema)
    }

    private func makeClient() throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: CredentialProvider(host: "localhost:3000", store: store),
            session: StructuredStub.session())
    }

    private static let mappingID = "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed"

    /// A mapping as the server reads it back: the input keys plus read-only metadata.
    private static let readMapping: JSONValue = [
        "id": .string(mappingID),
        "a": ["value": 1, "unit": "cup"],
        "b": ["value": 120, "unit": "g"],
        "source": "manual",
        "sourceMetadata": ["provenance": "synthetic"],
        "createdAt": "2026-01-01T00:00:00.000Z",
    ]

    // MARK: - The manifest

    @Test func everyFieldAStructuredRendererDrawsDeclaresASchema() {
        for descriptor in EntityCatalog.all {
            for field in descriptor.fields {
                let structured = field.controlRenderer.map(Self.structuredRenderers.contains) ?? false
                if structured {
                    #expect(field.valueSchema != nil, "\(descriptor.key.rawValue).\(field.key) has no schema")
                }
                if field.valueSchema != nil { #expect(structured) }
                if field.controlRenderer == .structuredField {
                    #expect(field.valueSchema == nil)
                    #expect(
                        NativeCoverageManifest.shared.structuredField[
                            "\(descriptor.key.rawValue).\(field.key)"]?.handoff != nil)
                }
            }
        }
    }

    @Test func unitMappingsDescribeRowsOfAmountsWithAnOpaqueId() throws {
        guard case .array(let item) = try schema(.product, "unitMappings").node,
            case .object(let fields) = item.node
        else { throw Failure("unitMappings is not rows of objects") }
        #expect(fields.map(\.key) == ["a", "b", "source", "id"])
        #expect(fields.first?.schema.node == .amount(upper: true))
        #expect(fields.last?.schema.isEdited == false)
        #expect(fields.last?.required == false)
    }

    @Test func labelNutritionIsANullableObjectWithAMapOfNutrients() throws {
        let nutrition = try schema(.product, "labelNutrition")
        #expect(nutrition.nullable)
        guard case .object(let fields) = nutrition.node,
            case .map(let keys, let value) = fields.first(where: { $0.key == "nutrients" })?.schema.node
        else { throw Failure("labelNutrition has no nutrients map") }
        #expect(keys.contains(LabeledOption(value: "saturated_fat", label: "Saturated fat")))
        #expect(value.node == .number(integer: false))
    }

    // MARK: - Round trip

    @Test func projectionDropsReadOnlyKeysAndKeepsTheRowId() throws {
        let projected = StructuredValue.project(
            .array([Self.readMapping]), to: try schema(.product, "unitMappings"))
        #expect(
            projected
                == .array([
                    [
                        "id": .string(Self.mappingID), "a": ["value": 1, "unit": "cup"],
                        "b": ["value": 120, "unit": "g"], "source": "manual",
                    ]
                ]))
    }

    @Test func anUntouchedStructuredFieldStaysOutOfThePatch() throws {
        let model = GenericEntityEditModel(
            descriptor: EntityCatalog[.product], mode: .update(id: "PRD-2345"), client: try makeClient(),
            original: ["id": "PRD-2345", "name": "Skillet", "unitMappings": [Self.readMapping]])
        #expect(try model.patch().isEmpty)
        #expect(!model.canSave)
    }

    @Test func editingOneRowSendsTheWholeArrayWithItsId() throws {
        let model = GenericEntityEditModel(
            descriptor: EntityCatalog[.product], mode: .update(id: "PRD-2345"), client: try makeClient(),
            original: ["id": "PRD-2345", "unitMappings": [Self.readMapping]])
        var rows = try #require(model.draft["unitMappings"]?.arrayValue)
        rows[0] = .object(
            try #require(rows[0].objectValue).merging(["b": ["value": 100, "unit": "g"]]) { $1 })
        model.draft["unitMappings"] = .array(rows)
        let sent = try #require(try model.patch().values["unitMappings"]?.arrayValue)
        #expect(sent.count == 1)
        #expect(sent[0]["id"] == .string(Self.mappingID))
        #expect(sent[0]["b"]?["value"] == 100)
        #expect(sent[0]["sourceMetadata"] == nil)
    }

    @Test func aClearedNullableObjectIsSentAsACleared() throws {
        let model = GenericEntityEditModel(
            descriptor: EntityCatalog[.product], mode: .update(id: "PRD-2345"), client: try makeClient(),
            original: [
                "id": "PRD-2345",
                "labelNutrition": [
                    "servingGrams": 44, "nutrients": ["protein": 3], "source": "synthetic label",
                    "createdAt": "ignored",
                ],
            ])
        #expect(try model.patch().isEmpty)
        model.draft["labelNutrition"] = .null
        #expect(try model.patch().cleared == ["labelNutrition"])
    }

    private struct Vector: Decodable {
        let entity: EntityKey
        let field: String
        let read: JSONValue
        let input: JSONValue
    }

    /// Each native-edited field's read payload, projected and shaped, is exactly the input the
    /// server accepts (`structured-roundtrip.json`; the web suite parses the same `input`s with
    /// the update schemas).
    @Test func everyEditedFieldRoundTripsItsReadPayloadToItsInput() throws {
        struct File: Decodable { let vectors: [Vector] }
        let vectors = try GoldenVectors.decode(File.self, named: "structured-roundtrip").vectors
        let covered = Set(vectors.map { "\($0.entity.rawValue).\($0.field)" })
        for descriptor in EntityCatalog.all {
            for field in descriptor.fields where field.valueSchema != nil {
                #expect(covered.contains("\(descriptor.key.rawValue).\(field.key)"))
            }
        }
        for vector in vectors {
            let schema = try schema(vector.entity, vector.field)
            let projected = StructuredValue.project(vector.read, to: schema)
            #expect(
                StructuredValue.wireValue(projected, schema: schema) == vector.input,
                "\(vector.entity.rawValue).\(vector.field)")
            // Untouched through the editor model, the field is not in the patch.
            let model = GenericEntityEditModel(
                descriptor: EntityCatalog[vector.entity], mode: .update(id: "X-1"),
                client: try makeClient(), original: .object([vector.field: vector.read]))
            #expect(try model.patch().isEmpty, "\(vector.entity.rawValue).\(vector.field) patch")
        }
    }

    @Test func storedEmptyTextOrNullsDoNotMakeAnUntouchedRowLookEdited() throws {
        let model = GenericEntityEditModel(
            descriptor: EntityCatalog[.product], mode: .update(id: "PRD-2345"), client: try makeClient(),
            original: [
                "id": "PRD-2345",
                "unitMappings": [
                    ["a": ["value": 1, "unit": "cup"], "b": ["value": 2, "unit": "g"], "source": ""]
                ],
                "externalIds": [["source": "synthetic", "kind": "asin", "externalId": "B0", "url": ""]],
            ])
        #expect(try model.patch().isEmpty)
        #expect(!model.canSave)
    }

    @Test func aRangeAmountKeepsAndSendsItsUpperValue() throws {
        let mappings = try schema(.product, "unitMappings")
        let row: JSONValue = [
            "a": ["value": 1, "unit": "cup", "upperValue": 2], "b": ["value": 100, "unit": "g"],
            "source": .null,
        ]
        let wire = StructuredValue.wireValue(.array([row]), schema: mappings)
        #expect(wire.arrayValue?.first?["a"]?["upperValue"] == 2)
        // A cleared range end is absent (the input is `.positive().optional()`), never `null`.
        let cleared = StructuredValue.setting(.null, at: ["a", "upperValue"], in: row)
        let sent = StructuredValue.wireValue(.array([cleared]), schema: mappings)
        #expect(sent.arrayValue?.first?["a"]?.objectValue?.keys.contains("upperValue") == false)
        #expect(StructuredValue.draws(path: ["0", "a", "upperValue"], in: .array([row]), schema: mappings))
    }

    // MARK: - Wire value

    @Test func unfilledOptionalTextIsLeftOutAndRequiredTextIsKeptForTheServerToReject() throws {
        let refs = try schema(.financialTransaction, "sourceRefs")
        let wire = StructuredValue.wireValue(
            .array([["source": "", "externalId": "ext-1"]]), schema: refs)
        #expect(wire == .array([["source": "", "externalId": "ext-1"]]))
        let ids = try schema(.product, "externalIds")
        let row = StructuredValue.wireValue(
            .array([["source": "synthetic", "kind": "asin", "externalId": "B0", "url": ""]]), schema: ids)
        // `url` is optional and nullable: an emptied box clears it rather than sending "".
        #expect(row == .array([["source": "synthetic", "kind": "asin", "externalId": "B0", "url": .null]]))
        // An empty optional list is absent, not `[]` (the input is `.min(1).optional()`).
        let optionalList = ValueSchema(
            node: .object(fields: [
                .init(
                    key: "note", label: "Note", required: false,
                    schema: ValueSchema(node: .text(format: nil))),
                .init(
                    key: "items", label: "Items", required: false,
                    schema: ValueSchema(node: .array(item: ValueSchema(node: .text(format: nil))))),
            ]))
        let sent = StructuredValue.wireValue(["note": "", "items": []], schema: optionalList)
        #expect(sent == .object([:]))
    }

    @Test func aMapDropsEmptyEntries() throws {
        let nutrition = StructuredValue.wireValue(
            ["servingGrams": 44, "nutrients": ["protein": 3, "fat": .null], "source": .null],
            schema: try schema(.product, "labelNutrition"))
        #expect(nutrition["nutrients"] == ["protein": 3])

    }

    @Test func blankValuesCarryOnlyRequiredKeys() throws {
        #expect(StructuredValue.blank(try schema(.product, "labelNutrition")) == .null)
        #expect(
            StructuredValue.blank(try schema(.product, "labelNutrition"), populated: true)
                == ["servingGrams": .null, "nutrients": [:], "source": .null])
    }

    @Test func positionsReadAndReplaceInsideRowsWithoutTouchingTheirSiblings() {
        let rows: JSONValue = [["a": ["value": 1, "unit": "cup"]], ["a": ["value": 2, "unit": "tbsp"]]]
        #expect(StructuredValue.value(at: ["1", "a", "unit"], in: rows) == "tbsp")
        #expect(StructuredValue.value(at: ["5", "a"], in: rows) == .null)
        let edited = StructuredValue.setting(3, at: ["0", "a", "value"], in: rows)
        #expect(StructuredValue.value(at: ["0", "a", "value"], in: edited) == 3)
        #expect(StructuredValue.value(at: ["1"], in: edited) == StructuredValue.value(at: ["1"], in: rows))
        // A key the row lacks is created.
        let created = StructuredValue.setting("manual", at: ["1", "source"], in: rows)
        #expect(StructuredValue.value(at: ["1", "source"], in: created) == "manual")
    }

    // MARK: - Validation issues

    @Test func drawsOnlyPositionsTheEditorShows() throws {
        let mappings = try schema(.product, "unitMappings")
        let value = StructuredValue.project(.array([Self.readMapping]), to: mappings)
        #expect(StructuredValue.draws(path: ["0", "a", "value"], in: value, schema: mappings))
        #expect(StructuredValue.draws(path: ["0", "source"], in: value, schema: mappings))
        #expect(!StructuredValue.draws(path: ["1", "a", "value"], in: value, schema: mappings))
        #expect(!StructuredValue.draws(path: ["0", "id"], in: value, schema: mappings))
        #expect(!StructuredValue.draws(path: ["0", "nope"], in: value, schema: mappings))
        #expect(!StructuredValue.draws(path: [], in: value, schema: mappings))
    }

    @Test func aRejectionLandsInsideTheValueOrOnTheFieldWhenNoPositionDrawsIt() async throws {
        defer { StructuredStub.handler.withLock { $0 = nil } }
        StructuredStub.handler.withLock { handler in
            handler = { _ in
                (
                    400,
                    Data(
                        #"{"code":"VALIDATION","message":"Invalid input","validationIssues":[{"code":"too_small","path":["unitMappings","0","a","value"],"message":"Too small"},{"code":"custom","path":["unitMappings","7","b"],"message":"No such row"},{"code":"custom","path":["unitMappings"],"message":"Duplicate edge"},{"code":"custom","path":["unitMappings","0","source"],"message":"Bad source"}]}"#
                            .utf8)
                )
            }
        }
        let model = GenericEntityEditModel(
            descriptor: EntityCatalog[.product], mode: .update(id: "PRD-2345"), client: try makeClient(),
            original: ["id": "PRD-2345", "unitMappings": [Self.readMapping]])
        model.draft["unitMappings"] = .array([
            .object(
                try #require(model.draft["unitMappings"]?.arrayValue?[0].objectValue)
                    .merging(["a": ["value": -1, "unit": "cup"]]) { $1 })
        ])
        #expect(await model.save() == false)
        #expect(model.nestedError("unitMappings", path: ["0", "a", "value"]) == "Too small")
        #expect(model.nestedError("unitMappings", path: ["0", "source"]) == "Bad source")
        #expect(model.fieldErrors["unitMappings"] == "No such row; Duplicate edge")
        #expect(model.bannerError == nil)
        #expect(model.draft["unitMappings"]?.arrayValue?.count == 1)
    }

    // MARK: - References, variants and row titles

    private static let text = ValueSchema(node: .text(format: nil))
    private static let optionalText = ValueSchema(nullable: true, node: .text(format: nil))

    /// A recipe line shaped like web's: a kind, the record it names (read nested, sent flat), and
    /// what the person typed. Synthetic, built here because native hands recipe sections to web.
    private static let line = ValueSchema(
        node: .object(fields: [
            .init(
                key: "type", label: "Type", required: true,
                schema: ValueSchema(
                    node: .enum(options: [
                        LabeledOption(value: "ingredient", label: "Ingredient"),
                        LabeledOption(value: "recipe", label: "Recipe"),
                    ]))),
            .init(
                key: "ingredientId", label: "Ingredient", required: false,
                schema: ValueSchema(nullable: true, node: .reference(entity: .ingredient)),
                readPath: "ingredient.id"),
            .init(
                key: "recipeId", label: "Recipe", required: false,
                schema: ValueSchema(nullable: true, node: .reference(entity: .recipe)),
                readPath: "recipe.id"),
            .init(key: "rawLine", label: "Raw line", required: false, schema: optionalText),
        ]))

    /// An account identity shaped like web's: a variant over `kind`.
    private static let identity = ValueSchema(
        node: .variant(
            discriminator: "kind",
            cases: [
                .init(
                    value: "credit_card", label: "Credit card",
                    fields: [
                        .init(key: "issuer", label: "Issuer", required: true, schema: text),
                        .init(key: "network", label: "Network", required: false, schema: optionalText),
                    ]),
                .init(
                    value: "cash", label: "Cash",
                    fields: [.init(key: "note", label: "Note", required: false, schema: text)]),
            ]))

    @Test func aReferenceIsReadFromItsNestedRecordAndSentAsItsCode() {
        let read: JSONValue = [
            "type": "ingredient", "rawLine": .null,
            "ingredient": ["id": "ING-2222", "name": "vector flour"],
            "createdAt": "2026-01-01T00:00:00.000Z",
        ]
        let projected = StructuredValue.project(read, to: Self.line)
        #expect(projected == ["type": "ingredient", "ingredientId": "ING-2222", "rawLine": .null])
        #expect(StructuredValue.wireValue(projected, schema: Self.line) == projected)
        #expect(StructuredValue.blank(Self.line.fieldSchema("ingredientId")) == .null)
        #expect(!StructuredValue.draws(path: ["ingredientId", "id"], in: projected, schema: Self.line))
        #expect(StructuredValue.draws(path: ["ingredientId"], in: projected, schema: Self.line))
    }

    @Test func aVariantKeepsOnlyItsChosenCasesKeys() {
        let read: JSONValue = [
            "kind": "credit_card", "issuer": "Synthetic Bank", "note": "stale", "createdAt": "x",
        ]
        let projected = StructuredValue.project(read, to: Self.identity)
        #expect(projected == ["kind": "credit_card", "issuer": "Synthetic Bank"])
        // An emptied optional key of the case is `null` where it takes it; the tag always rides.
        let edited = StructuredValue.setting("", at: ["network"], in: projected)
        #expect(
            StructuredValue.wireValue(edited, schema: Self.identity)
                == ["kind": "credit_card", "issuer": "Synthetic Bank", "network": .null])
        // No case is chosen until the person picks one; picking starts that case over.
        #expect(StructuredValue.blank(Self.identity) == .null)
        guard case .variant(_, let cases) = Self.identity.node else {
            Issue.record("Expected variant schema for Self.identity")
            return
        }
        let card: JSONValue = ["kind": "credit_card", "issuer": ""]
        #expect(StructuredValue.blankCase(discriminator: "kind", cases[0]) == card)
        #expect(StructuredValue.draws(path: ["kind"], in: projected, schema: Self.identity))
        #expect(StructuredValue.draws(path: ["issuer"], in: projected, schema: Self.identity))
        #expect(!StructuredValue.draws(path: ["note"], in: projected, schema: Self.identity))
        #expect(!StructuredValue.draws(path: ["issuer"], in: .null, schema: Self.identity))
    }

    @Test func rowsAreTitledByTheirContentAndNeverByACode() throws {
        let names = ["ING-3333": "vector water", "RCP-2222": "Vector starter"]
        let named: (StructuredValue.RowReference) -> String? = { names[$0.id] }
        let unparsed: JSONValue = ["type": "ingredient", "ingredientId": "ING-3333", "rawLine": .null]
        #expect(
            StructuredValue.rowTitle(unparsed, schema: Self.line, referenceTitle: named) == "vector water")
        #expect(
            StructuredValue.rowReference(unparsed, schema: Self.line)
                == .init(entity: .ingredient, id: "ING-3333"))
        let subRecipe: JSONValue = ["type": "recipe", "recipeId": "RCP-2222"]
        #expect(
            StructuredValue.rowTitle(subRecipe, schema: Self.line, referenceTitle: named) == "Vector starter")
        // Unresolved, the kind titles the line; typed text wins over the record's name.
        #expect(StructuredValue.rowTitle(unparsed, schema: Self.line) == "Ingredient")
        #expect(
            StructuredValue.rowTitle(
                StructuredValue.setting("1 cup water", at: ["rawLine"], in: unparsed), schema: Self.line,
                referenceTitle: named) == "1 cup water")
        #expect(StructuredValue.rowTitle(["kind": "cash"], schema: Self.identity) == "Cash")
        #expect(StructuredValue.rowTitle(.null, schema: Self.identity) == nil)

        // A unit mapping is a declared `pair`: its row reads as the equation.
        guard case .array(let mapping) = try schema(.product, "unitMappings").node else {
            throw Failure("unitMappings is not a list")
        }
        #expect(mapping.layout == .pair)
        let row = StructuredValue.project(Self.readMapping, to: mapping)
        #expect(StructuredValue.rowTitle(row, schema: mapping) == "1 cup = 120 g")
        let range = StructuredValue.setting(2, at: ["a", "upperValue"], in: row)
        #expect(StructuredValue.rowTitle(range, schema: mapping) == "1–2 cup = 120 g")
        let fractional = StructuredValue.setting(
            1.5, at: ["a", "value"], in: StructuredValue.setting(120.5, at: ["b", "value"], in: row))
        #expect(StructuredValue.rowTitle(fractional, schema: mapping) == "1.5 cup = 120.5 g")
        // Half-filled, the pair falls back to the row's typed text.
        let unfilled = StructuredValue.setting(.null, at: ["b", "value"], in: row)
        #expect(StructuredValue.rowTitle(unfilled, schema: mapping) == "manual")
    }

    @Test func settingExistingRejectsOutOfBoundsArrayAndScalarNodes() {
        let body: JSONValue = ["changes": [["amount": ["value": 1]]], "scalar": "text"]
        let updated = StructuredValue.settingExisting(
            .number(2.5), at: ["changes", "0", "amount", "value"][...], in: body)
        #expect(
            updated.map { StructuredValue.value(at: ["changes", "0", "amount", "value"], in: $0) }
                == .number(2.5))
        #expect(
            StructuredValue.settingExisting(.number(2), at: ["changes", "5", "value"][...], in: body)
                == nil)
        #expect(
            StructuredValue.settingExisting(.string("x"), at: ["scalar", "nested"][...], in: body)
                == nil)
        #expect(
            StructuredValue.settingExisting(.string("x"), at: ["missing", "nested"][...], in: body)
                == nil)
    }

    @Test func collectionCopyIsNamedFromTheFieldLabel() {
        #expect(StructuredValue.rowNoun("External IDs") == "external ID")
        #expect(StructuredValue.rowNoun("Unit mappings") == "unit mapping")
        #expect(StructuredValue.inSentence("External IDs") == "external IDs")
    }

    @Test func redundantTagsMatchTheSharedRule() {
        let matches = RedundantTokens.matches(
            values: ["Synthetic-Brand", "pants", "accessories", "M18", "1/4-hex", "ecosystem", "Alias One"],
            restating: [
                ("brandName", ["Synthetic Brand"]),
                ("classification", ["Apparel", "Pant", "Accessory"]),
                ("feature", []),
                ("alias", ["alias-one"]),
            ])
        #expect(
            matches == [
                .init(value: "Synthetic-Brand", reason: "brandName", matched: "Synthetic Brand"),
                .init(value: "pants", reason: "classification", matched: "Pant"),
                .init(value: "accessories", reason: "classification", matched: "Accessory"),
                .init(value: "Alias One", reason: "alias", matched: "alias-one"),
            ])
        #expect(
            matches.first.map(RedundantTokens.warning) == "Restates the brand: Synthetic Brand")
        #expect(RedundantTokens.matches(values: ["pants"], restating: []).isEmpty)
    }

    private struct Failure: Error, CustomStringConvertible {
        let description: String
        init(_ description: String) { self.description = description }
    }
}

extension ValueSchema {
    fileprivate func fieldSchema(_ key: String) -> ValueSchema {
        guard case .object(let fields) = node, let field = fields.first(where: { $0.key == key }) else {
            return ValueSchema(node: .constant(value: .null))
        }
        return field.schema
    }
}
