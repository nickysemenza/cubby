import Foundation

/// The editor model for a structured field's `JSONValue`, driven by its `ValueSchema`: the pure
/// operations the generic structured-value editor needs, none of them per entity or per field.
/// The server stays the only validator; this only keeps a value shaped like the input schema
/// (so a read payload can round-trip into a patch) and maps the server's issues back onto it.
public enum StructuredValue {
    // MARK: - Read payload to input schema

    /// `value` clipped to what `schema` declares. A read payload carries keys the input schema
    /// rejects (a mapping's `sourceMetadata`, timestamps); sending them back would fail a strict
    /// schema and make an untouched row look edited. Hidden keys the schema declares (`id`) stay,
    /// so an untouched row updates in place.
    public static func project(_ value: JSONValue, to schema: ValueSchema) -> JSONValue {
        switch (schema.node, value) {
        case (.amount(let upper), .object(let object)):
            let keys = upper ? ["value", "unit", "upperValue"] : ["value", "unit"]
            return .object(object.filter { keys.contains($0.key) })
        case (.object(let fields), .object(let object)):
            return .object(projectFields(object, fields))
        case (.array(let item), .array(let items)):
            return .array(items.map { project($0, to: item) })
        case (.map(let keys, let item), .object(let object)):
            let allowed = Set(keys.map(\.value))
            return .object(
                object.filter { allowed.contains($0.key) }.mapValues { project($0, to: item) })
        case (.variant(let discriminator, let cases), .object(let object)):
            guard let match = chosenCase(object, discriminator, cases) else { return value }
            var projected = projectFields(object, match.chosen.fields)
            projected[discriminator] = .string(match.tag)
            return .object(projected)
        default:
            return value
        }
    }

    /// Retain only input keys. A key the read does not carry at its own name is read from the
    /// field's `readPath` (the nested record a flat input id names), and a required constant the
    /// read did not carry is filled, so a read line is exactly the input line.
    private static func projectFields(
        _ object: [String: JSONValue], _ fields: [ValueSchema.Field]
    ) -> [String: JSONValue] {
        var projected: [String: JSONValue] = [:]
        for field in fields {
            if let child = object[field.key] {
                projected[field.key] = project(child, to: field.schema)
            } else if let readPath = field.readPath,
                case let found = value(at: readPath.components(separatedBy: "."), in: .object(object)),
                found != .null
            {
                projected[field.key] = project(found, to: field.schema)
            } else if field.required, case .constant(let fixed) = field.schema.node {
                projected[field.key] = fixed
            }
        }
        return projected
    }

    /// The case of a variant value its discriminator names, or nil.
    private static func chosenCase(
        _ object: [String: JSONValue], _ discriminator: String, _ cases: [ValueSchema.Case]
    ) -> (tag: String, chosen: ValueSchema.Case)? {
        guard let tag = object[discriminator]?.stringValue,
            let chosen = cases.first(where: { $0.value == tag })
        else { return nil }
        return (tag, chosen)
    }

    // MARK: - New values

    /// What a new row or newly added object starts as. Only required keys are present; text is
    /// empty and a number unset, so an unfilled row is rejected by the server rather than guessed.
    /// A nullable schema starts `null` unless `populated`, and a variant starts `null` (no case
    /// chosen): the person picks one, never a default the editor guessed.
    public static func blank(_ schema: ValueSchema, populated: Bool = false) -> JSONValue {
        if schema.nullable && !populated { return .null }
        switch schema.node {
        case .text: return .string("")
        case .number, .reference: return .null
        case .boolean: return .bool(false)
        case .enum(let options):
            return options.first.map { .string($0.value) } ?? .null
        case .amount: return .object(["value": .null, "unit": .string("")])
        case .constant(let value): return value
        case .object(let fields): return .object(blankFields(fields))
        case .array: return .array([])
        case .map: return .object([:])
        case .variant: return .null
        }
    }

    private static func blankFields(_ fields: [ValueSchema.Field]) -> [String: JSONValue] {
        var object: [String: JSONValue] = [:]
        for field in fields where field.required { object[field.key] = blank(field.schema) }
        return object
    }

    /// A variant value of `chosen`: its tag and its required keys. Choosing another case starts
    /// over, so no key of the previous case rides along.
    public static func blankCase(discriminator: String, _ chosen: ValueSchema.Case) -> JSONValue {
        var object = blankFields(chosen.fields)
        object[discriminator] = .string(chosen.value)
        return .object(object)
    }

    // MARK: - Draft to wire value

    /// The value the editor sends: an unfilled optional text/number is left out (or `null` where
    /// the schema takes `null`). A required one is kept as typed so the server's rejection, not a
    /// silent omission, tells the person what to fill.
    public static func wireValue(_ value: JSONValue, schema: ValueSchema) -> JSONValue {
        normalize(value, schema: schema, required: true) ?? .null
    }

    private static func normalize(_ value: JSONValue, schema: ValueSchema, required: Bool) -> JSONValue? {
        // What an unfilled value becomes: `null` where the schema takes it, as typed where the key
        // is required, otherwise absent. Spelled out because `JSONValue` is
        // `ExpressibleByNilLiteral`, so a `nil` in a ternary here resolves to `.null`.
        func unfilled(_ typed: JSONValue) -> JSONValue? {
            if schema.nullable { return JSONValue.null }
            if required { return typed }
            return Optional<JSONValue>.none
        }
        switch (schema.node, value) {
        case (_, .null):
            return unfilled(.null)
        case (.text, .string(let text)):
            return text.isEmpty ? unfilled(value) : value
        case (.amount, .object(var object)):
            // The range end is optional and not nullable: an emptied one is absent.
            if object["upperValue"] == .null { object.removeValue(forKey: "upperValue") }
            guard let quantity = object["value"], quantity != .null else { return unfilled(.object(object)) }
            return .object(object)
        case (.object(let fields), .object(let object)):
            return .object(normalizeFields(object, fields))
        case (.array(let item), .array(let items)):
            // An empty optional list is absent (the input says `.min(1).optional()`).
            if items.isEmpty && !required { return unfilled(value) }
            return .array(items.map { normalize($0, schema: item, required: true) ?? .null })
        case (.map(_, let item), .object(let object)):
            // A map's present keys are its rows: an emptied one is removed, never sent as `null`.
            // (`JSONValue` is `ExpressibleByNilLiteral`, so this filters rather than returning nil.)
            return .object(
                object.mapValues { normalize($0, schema: item, required: true) ?? .null }
                    .filter { $0.value != .null })
        case (.variant(let discriminator, let cases), .object(let object)):
            guard let match = chosenCase(object, discriminator, cases) else { return value }
            var normalized = normalizeFields(object, match.chosen.fields)
            normalized[discriminator] = .string(match.tag)
            return .object(normalized)
        default:
            return value
        }
    }

    private static func normalizeFields(
        _ object: [String: JSONValue], _ fields: [ValueSchema.Field]
    ) -> [String: JSONValue] {
        var normalized: [String: JSONValue] = [:]
        for field in fields {
            guard let child = object[field.key] else { continue }
            if let wire = normalize(child, schema: field.schema, required: field.required) {
                normalized[field.key] = wire
            }
        }
        return normalized
    }

    // MARK: - Positions

    /// The value `path` (object keys and array indices, as a validation issue spells them) names
    /// inside `root`; `null` where nothing is there.
    public static func value(at path: [String], in root: JSONValue) -> JSONValue {
        var current = root
        for step in path {
            if let index = Int(step), case .array(let items) = current {
                current = items.indices.contains(index) ? items[index] : .null
            } else {
                current = current[step] ?? .null
            }
        }
        return current
    }

    /// `root` with the value at `path` replaced. An existing array index is replaced in place;
    /// any other step is an object key, created (with its parents) when absent.
    public static func setting(_ new: JSONValue, at path: ArraySlice<String>, in root: JSONValue) -> JSONValue
    {
        setValue(new, at: path, in: root, createMissingContainers: true) ?? new
    }

    /// `root` with the value at `path` replaced only when every intermediate node is an `.object`
    /// or an in-bounds `.array` index; returns `nil` on out-of-bounds indices or scalar nodes.
    static func settingExisting<Step: StringProtocol>(
        _ new: JSONValue, at path: ArraySlice<Step>, in root: JSONValue
    ) -> JSONValue? {
        setValue(new, at: path, in: root, createMissingContainers: false)
    }

    private static func setValue<Step: StringProtocol>(
        _ new: JSONValue,
        at path: ArraySlice<Step>,
        in root: JSONValue,
        createMissingContainers: Bool
    ) -> JSONValue? {
        guard let step = path.first else { return new }
        let rest = path.dropFirst()
        switch root {
        case .array(var items):
            guard let index = Int(step), items.indices.contains(index) else { break }
            guard
                let updated = setValue(
                    new, at: rest, in: items[index],
                    createMissingContainers: createMissingContainers)
            else { return nil }
            items[index] = updated
            return .array(items)
        case .object(var object):
            let key = String(step)
            guard
                let updated = setValue(
                    new, at: rest, in: object[key] ?? .null,
                    createMissingContainers: createMissingContainers)
            else { return nil }
            object[key] = updated
            return .object(object)
        default:
            break
        }
        guard createMissingContainers else { return nil }
        var object: [String: JSONValue] = [:]
        object[String(step)] =
            setValue(new, at: rest, in: .null, createMissingContainers: true) ?? new
        return .object(object)
    }

    // MARK: - Validation issues

    /// Whether the editor draws a place for `path` (relative to the field's value): a visible
    /// object key, an existing row, a present map entry, or an amount's value or unit. An issue that names
    /// anywhere else belongs under the field, not at a position that does not exist on screen.
    public static func draws(path: [String], in value: JSONValue?, schema: ValueSchema) -> Bool {
        guard let head = path.first else { return false }
        let rest = Array(path.dropFirst())
        switch schema.node {
        case .amount(let upper):
            return rest.isEmpty
                && (upper ? ["value", "unit", "upperValue"] : ["value", "unit"]).contains(head)
        case .object(let fields):
            return drawsField(head, rest, value, fields)
        case .array(let item):
            guard let index = Int(head), let element = value?.arrayValue?[safe: index] else { return false }
            return rest.isEmpty || draws(path: rest, in: element, schema: item)
        case .map(_, let item):
            guard let entry = value?[head] else { return false }
            return rest.isEmpty || draws(path: rest, in: entry, schema: item)
        case .variant(let discriminator, let cases):
            // The case picker draws the tag; only the chosen case's keys are on screen.
            if head == discriminator { return rest.isEmpty }
            guard let object = value?.objectValue, let match = chosenCase(object, discriminator, cases)
            else { return false }
            return drawsField(head, rest, value, match.chosen.fields)
        case .text, .number, .boolean, .enum, .reference, .constant:
            return false
        }
    }

    private static func drawsField(
        _ key: String, _ rest: [String], _ value: JSONValue?, _ fields: [ValueSchema.Field]
    ) -> Bool {
        guard let field = fields.first(where: { $0.key == key }), field.schema.isEdited else { return false }
        return rest.isEmpty || draws(path: rest, in: value?[key], schema: field.schema)
    }

    // MARK: - Row titles

    /// A record a composite value names: its first filled reference.
    public struct RowReference: Hashable, Sendable {
        public let entity: EntityKey
        public let id: String
    }

    /// A composite value's drawn fields: an object's, or its chosen variant case's.
    private static func drawnFields(
        _ object: [String: JSONValue], _ schema: ValueSchema
    ) -> [ValueSchema.Field] {
        switch schema.node {
        case .object(let fields): fields.filter(\.schema.isEdited)
        case .variant(let discriminator, let cases):
            chosenCase(object, discriminator, cases)?.chosen.fields.filter(\.schema.isEdited) ?? []
        default: []
        }
    }

    /// The first filled reference among a composite value's drawn fields, or nil.
    public static func rowReference(_ value: JSONValue, schema: ValueSchema) -> RowReference? {
        guard let object = value.objectValue else { return nil }
        for field in drawnFields(object, schema) {
            if case .reference(let entity) = field.schema.node, let id = object[field.key]?.stringValue,
                !id.isEmpty
            {
                return RowReference(entity: entity, id: id)
            }
        }
        return nil
    }

    /// The fields a `pair` layout joins as `A = B`: an object's first two drawn fields.
    public static func pairFields(_ schema: ValueSchema) -> (ValueSchema.Field, ValueSchema.Field)? {
        guard schema.layout == .pair, case .object(let fields) = schema.node else { return nil }
        let drawn = fields.filter(\.schema.isEdited)
        guard drawn.count >= 2 else { return nil }
        return (drawn[0], drawn[1])
    }

    /// An amount as `1 cup` or `1–2 cup`, once it has a quantity.
    private static func amountText(_ value: JSONValue?) -> String? {
        guard let quantity = value?["value"]?.doubleValue else { return nil }
        let upper = value?["upperValue"]?.doubleValue
        let amount =
            upper.map { "\(ValueFormat.number(quantity))–\(ValueFormat.number($0))" }
            ?? ValueFormat.number(quantity)
        let unit = value?["unit"]?.stringValue?.trimmingCharacters(in: .whitespaces) ?? ""
        return unit.isEmpty ? amount : "\(amount) \(unit)"
    }

    /// A composite array row's heading from its own content: a `pair` value's equation, else the
    /// first drawn text a person typed, else the name of the first record it references (when
    /// `referenceTitle` knows it), else the chosen label of its first enum or variant case, else
    /// nil (the caller numbers the row). A reference's code is never a title. Mirrors web's
    /// `rowTitle`.
    public static func rowTitle(
        _ value: JSONValue, schema: ValueSchema, referenceTitle: (RowReference) -> String? = { _ in nil }
    ) -> String? {
        guard let object = value.objectValue else { return nil }
        if let pair = pairFields(schema), let a = amountText(object[pair.0.key]),
            let b = amountText(object[pair.1.key])
        {
            return "\(a) = \(b)"
        }
        let fields = drawnFields(object, schema)
        for field in fields {
            if case .text = field.schema.node,
                let text = object[field.key]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                !text.isEmpty
            {
                return text
            }
        }
        if let reference = rowReference(value, schema: schema),
            let name = referenceTitle(reference)?.trimmingCharacters(in: .whitespacesAndNewlines),
            !name.isEmpty
        {
            return name
        }
        for field in fields {
            if case .enum(let options) = field.schema.node, let chosen = object[field.key]?.stringValue,
                let option = options.first(where: { $0.value == chosen })
            {
                return option.label
            }
        }
        if case .variant(let discriminator, let cases) = schema.node {
            return chosenCase(object, discriminator, cases)?.chosen.label
        }
        return nil
    }

    // MARK: - Labels

    /// A field label inside a sentence: lowercased, keeping an acronym (`External IDs` ->
    /// `external IDs`).
    public static func inSentence(_ label: String) -> String {
        label.split(separator: " ", omittingEmptySubsequences: false).map { word in
            let letters = word.hasSuffix("s") ? word.dropLast() : word[...]
            return letters.count > 1 && letters.allSatisfy(\.isUppercase) ? String(word) : word.lowercased()
        }
        .joined(separator: " ")
    }

    /// One row of a list labelled `label`, inside a sentence: `External IDs` -> `external ID`.
    public static func rowNoun(_ label: String) -> String {
        let singular = label.count > 1 && label.hasSuffix("s") ? String(label.dropLast()) : label
        return inSentence(singular)
    }
}

extension ValueSchema {
    /// Whether the editor draws a control for this schema: a fixed constant and an opaque `uuid`
    /// (a row's id, kept so an untouched row updates in place) are carried, never shown.
    public var isEdited: Bool {
        switch node {
        case .constant: false
        case .text(let format): format != "uuid" && format != "opaque"
        default: true
        }
    }
}

extension Array {
    fileprivate subscript(safe index: Int) -> Element? {
        indices.contains(index) ? self[index] : nil
    }
}
