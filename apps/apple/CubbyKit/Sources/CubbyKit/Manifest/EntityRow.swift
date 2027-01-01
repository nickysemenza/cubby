import Foundation

/// Server-supplied fold metadata on a Products list leader row (`entity.list` with `foldGroups: true`).
public struct ProductGroupFold: Sendable, Hashable {
    public enum Kind: String, Sendable, Hashable {
        case sizes
        case versions
    }

    public let count: Int
    public let kind: Kind

    public init(count: Int, kind: Kind) {
        self.count = count
        self.kind = kind
    }

    public var label: String { "\(count) \(kind.rawValue)" }
}

/// A generic entity's raw JSON, projected into the handful of fields Browse and the CLI actually
/// render. Every entity in `EntityCatalog` maps through here — there is no per-entity Swift type.
public struct EntityRow: Identifiable, Sendable, Hashable {
    public let id: String
    public let title: String
    public let subtitle: String?
    public let imageURL: URL?
    public let raw: JSONValue
    public let nativePresentation: NativeDetailPresentation?

    public init(
        id: String, title: String, subtitle: String?, imageURL: URL?, raw: JSONValue,
        nativePresentation: NativeDetailPresentation? = nil
    ) {
        self.id = id
        self.title = title
        self.subtitle = subtitle
        self.imageURL = imageURL
        self.raw = raw
        self.nativePresentation = nativePresentation
    }

    /// The row's `raw` payload as a typed alias (`row.decode(ProductDetail.self)`), for a slot
    /// that needs more than keyed access. `raw` was projected from the decoded typed value with
    /// the same date spelling `JSONDecoder.cubby()` reads, so the round trip is lossless.
    public func decode<T: Decodable>(_ type: T.Type = T.self) throws -> T {
        try raw.decoded(T.self)
    }

    /// The entity's image ids in display order — the order `setImageOrder` rewrites. Read from a
    /// detail payload's `attachments`; a list row carries none and answers `[]`.
    public var imageIDs: [ImageCode] {
        raw["attachments"]?.arrayValue?.compactMap { $0["id"]?.stringValue.map { ImageCode($0) } } ?? []
    }

    /// Present on folded Products list leader rows (`count >= 2`). Nil on ordinary or expanded rows.
    public var groupFold: ProductGroupFold? {
        guard let fold = raw["groupFold"]?.objectValue,
            let countNumber = fold["count"]?.doubleValue
        else { return nil }
        let count = Int(countNumber)
        guard count >= 2 else { return nil }
        let kind = fold["kind"]?.stringValue.flatMap(ProductGroupFold.Kind.init(rawValue:)) ?? .versions
        return ProductGroupFold(count: count, kind: kind)
    }

    /// Server-formatted distinguishing fact label on expanded group member rows (e.g. `"16 oz"`).
    public var groupDiff: String? {
        guard let text = raw["groupDiff"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
            !text.isEmpty
        else { return nil }
        return text
    }
}

extension EntityDescriptor {
    /// Inputs to the Spotlight title, subtitle, placement breadcrumb and thumbnail.
    var spotlightFields: [String] {
        let readKeys = Set(fields.compactMap(\.readKey))
        var selected: Set<String> = ["id", titleField, "displayCover"]
        if readKeys.contains("primaryPlacement") { selected.insert("primaryPlacement") }
        for field in fields where field.mobileSlot == "subtitle" {
            selected.insert(field.key)
            for path in [field.readPath, field.labelPath, field.explanation?.projections["list"]] {
                if let root = path?.prefix(while: { $0 != "." && $0 != "[" }) {
                    selected.insert(String(root))
                }
            }
            if field.reference != nil {
                let stem = field.key.hasSuffix("Id") ? String(field.key.dropLast(2)) : field.key
                selected.formUnion([stem, "\(stem)Name", "\(stem)Allocations"].filter(readKeys.contains))
            }
        }
        return selected.sorted()
    }

    /// What a reference to one of these reads as when no name came with it; never its code.
    public var linkedRecordLabel: String { "Linked \(singular.lowercased())" }

    /// The glyph for a record without an emoji or image: a declared option glyph (a product
    /// category's family), then the entity named by `recordIconEntityField`, then the type's own.
    public func recordSymbol(in row: EntityRow) -> CubbyIcon {
        if let glyph = recordGlyph,
            let value = row.raw.recordValue(glyph.field)?.stringValue,
            let symbol = glyph.symbols[value]
        {
            return symbol
        }
        guard let field = recordIconEntityField,
            let value = row.raw.recordValue(field)?.stringValue,
            let entity = EntityKey(rawValue: value)
        else { return icon }
        return EntityCatalog[entity].icon
    }

    public func recordEmoji(in row: EntityRow) -> String? {
        recordEmojiField.flatMap { row.raw.recordValue($0)?.stringValue }
    }

    /// Projects a raw list/detail row into an `EntityRow`. `nil` when the object carries no `id` —
    /// the one field every entity is guaranteed to have.
    public func row(from object: JSONValue) -> EntityRow? {
        row(from: object, nativePresentation: nil)
    }

    func row(from object: JSONValue, nativePresentation: NativeDetailPresentation?) -> EntityRow? {
        guard let id = object["id"]?.stringValue else { return nil }

        let title: String
        if let value = object.recordValue(titleField)?.stringValue, !value.isEmpty {
            title = value
        } else {
            title = id
        }

        // The catalog's mobile `subtitle` columns, in declared priority; a row carries no hand-named key.
        let subtitle =
            fields.filter { $0.mobileSlot == "subtitle" }
            .sorted { ($0.mobilePriority ?? .max) < ($1.mobilePriority ?? .max) }
            .compactMap { field -> String? in
                let base = field.key.hasSuffix("Id") ? String(field.key.dropLast(2)) : field.key
                let value: String?
                if field.reference != nil {
                    if let envelope = FieldEnvelope.of(object, field: field) {
                        let id = envelope.effectiveValue?.stringValue
                        // A code adds nothing a member can read, so an unnamed one is no subtitle.
                        value = id.flatMap {
                            FieldEnvelopePresentation.referenceName(
                                in: object, field: field, effectiveID: $0)
                        }
                    } else {
                        value =
                            field.labelPath.flatMap { object.pathText($0) }
                            ?? object[base]?["name"]?.stringValue
                            ?? object["\(base)Name"]?.stringValue
                            ?? object[field.key]?["name"]?.stringValue
                    }
                } else {
                    value = field.surfaceValue(in: object, surface: "list")?.stringValue.map { code in
                        // A date subtitle reads as its calendar day, never the raw ISO value.
                        if field.kind == .date || field.kind == .timestamp {
                            return DatePresentation.absolute(of: code, compact: true) ?? code
                        }
                        return (field.controlOptions ?? field.valueOptions)?.first { $0.value == code }?.label
                            ?? code
                    }
                }
                guard let value, !value.isEmpty else {
                    return nil
                }
                return value
            }
            .first

        return EntityRow(
            id: id,
            title: title,
            subtitle: subtitle,
            imageURL: object.displayCoverURL,
            raw: object, nativePresentation: nativePresentation
        )
    }
}
