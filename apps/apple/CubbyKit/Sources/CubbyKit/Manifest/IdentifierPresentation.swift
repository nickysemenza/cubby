import Foundation

/// Thin native adapter over the generated kind vocabulary and Rust barcode recognition.
public struct IdentifierPresentation: Sendable {
    public let source: String
    public let label: String
    public let value: String
    public let canonical: String?
    public let role: String?
    public let url: URL?

    public init?(_ row: JSONValue) {
        guard let source = row["source"]?.stringValue,
            let rawKind = row["kind"]?.stringValue, let kind = IdentifierKind(rawValue: rawKind),
            let canonical = row["externalId"]?.stringValue
        else { return nil }
        let isbn = kind.isBarcode ? ScanCodes.isbnFromGtin(canonical) : nil
        self.source = source
        self.label = isbn == nil ? kind.label : "ISBN-13"
        self.value = isbn ?? canonical
        self.canonical = value == canonical ? nil : canonical
        self.role = row["isPrimary"]?.boolValue.map { $0 ? "Primary" : "Secondary" }
        if source == "amazon", kind == .asin {
            var components = URLComponents(string: "https://www.amazon.com")
            components?.path = "/dp/\(canonical)"
            self.url = components?.url
        } else {
            self.url = row["url"]?.stringValue.flatMap(URL.init(string:))
        }
    }

    public var text: String {
        "\(source) · \(label): \(value)" + (canonical.map { " (GTIN: \($0))" } ?? "")
            + (role.map { " · \($0)" } ?? "")
    }

    public static func grouped(_ value: JSONValue) -> [IdentifierPresentation] {
        let rows = value.arrayValue ?? []
        var slots: [[JSONValue]] = []
        for row in rows {
            if let index = slots.firstIndex(where: {
                $0.first?["source"] == row["source"] && $0.first?["kind"] == row["kind"]
            }) {
                slots[index].append(row)
            } else {
                slots.append([row])
            }
        }
        return slots.flatMap { group in
            (group.filter { $0["isPrimary"]?.boolValue == true }
                + group.filter { $0["isPrimary"]?.boolValue != true })
                .compactMap(Self.init)
        }
    }

    /// Only committed, typed before/after rows describe applied effects. Missing evidence is not empty.
    public static func effects(before: JSONValue?, after: JSONValue?) -> [String] {
        guard let before, let after else { return [] }
        let previousRaw = before == .null ? [] : before.arrayValue
        let currentRaw = after == .null ? [] : after.arrayValue
        guard let previousRaw, let currentRaw else { return [] }
        let previous = previousRaw.compactMap { row in Self(row).map { (raw: row, shown: $0) } }
        let current = currentRaw.compactMap { row in Self(row).map { (raw: row, shown: $0) } }
        guard previous.count == previousRaw.count, current.count == currentRaw.count else { return [] }
        func sameKey(_ a: JSONValue, _ b: JSONValue) -> Bool {
            ["source", "kind", "externalId"].allSatisfy { a[$0] == b[$0] }
        }
        func describe(_ shown: Self) -> String {
            shown.text + (shown.url.map { " · \($0.absoluteString)" } ?? "")
        }
        var result: [String] = []
        for entry in previous where !current.contains(where: { sameKey(entry.raw, $0.raw) }) {
            result.append("Removed: \(describe(entry.shown))")
        }
        for entry in current {
            guard let old = previous.first(where: { sameKey(entry.raw, $0.raw) }) else {
                result.append("Added: \(describe(entry.shown))")
                continue
            }
            if old.raw["isPrimary"] != entry.raw["isPrimary"] {
                result.append(
                    "\(entry.raw["isPrimary"]?.boolValue == true ? "Made primary" : "Made secondary"): \(describe(entry.shown))"
                )
            }
            let oldURL = storedURL(old.raw)
            let newURL = storedURL(entry.raw)
            if oldURL != newURL {
                result.append(
                    "Changed URL: \(describe(entry.shown)) · \(oldURL ?? "(empty)") → \(newURL ?? "(empty)")"
                )
            }
        }
        return result
    }

    /// Read-side URL policy must not validate or repair a historical identity.
    private static func storedURL(_ row: JSONValue) -> String? {
        if row["source"]?.stringValue == "amazon", row["kind"]?.stringValue == "asin" { return nil }
        return row["url"]?.stringValue
    }

    public enum InputError: LocalizedError {
        case invalidBarcode
        public var errorDescription: String? { "Invalid barcode: enter a valid UPC, EAN, GTIN or ISBN." }
    }

    public static func storedRow(_ row: [String: JSONValue]) throws -> [String: JSONValue] {
        var row = row
        let source = row["source"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let source { row["source"] = .string(source) }
        guard let rawKind = row["kind"]?.stringValue, let kind = IdentifierKind(rawValue: rawKind),
            let rawValue = row["externalId"]?.stringValue
        else { return row }
        if kind.isBarcode {
            guard let gtin = ScanCodes.gtin14(rawValue) else { throw InputError.invalidBarcode }
            row["externalId"] = .string(gtin)
        }
        if (source == "amazon" && kind == .asin) || row["url"] == nil {
            row["url"] = .null
        }
        return row
    }
}
