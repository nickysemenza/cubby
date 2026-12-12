import CubbyKit
import Foundation

/// The one place a catalog field's raw JSON becomes display text: `format` first (`currency`,
/// `signedCurrency`, `plainDate`, `timestamp`, `external-link`, `amount`), then `kind`. Nothing
/// here issues a request; a value the projection did not carry is simply absent (`nil`).
package nonisolated enum EntityFieldValue {
    /// A reference field's target: the id under the field's own key, and the display name the
    /// server projected beside it (`<key minus Id>Name`, or a nested `<stem>.name`).
    package struct Reference: Hashable {
        package let entity: EntityKey
        package let id: String
        package let name: String?
        package var emoji: String? = nil
    }

    /// One item of a `resolvedList` value (a Product's owners): what to show, the record it
    /// names, and whether it is only inherited (drawn with the shared marker).
    package struct ResolvedItem: Hashable {
        package let label: String
        package let reference: Reference?
        package let inherited: Bool
    }

    /// The items of a `resolvedList` field; nil for any other format.
    package static func resolvedItems(in raw: JSONValue, field: FieldDescriptor, surface: String)
        -> [ResolvedItem]?
    {
        guard field.format == "resolvedList" else { return nil }
        return resolvedItems(FieldEnvelopePresentation.readValue(in: raw, field: field, surface: surface))
    }

    package static func resolvedItems(_ value: JSONValue?) -> [ResolvedItem] {
        guard let value, value != .null,
            let items = try? value.decoded([ResolvedListItem].self)
        else { return [] }
        return items.map { item in
            ResolvedItem(
                label: item.label,
                reference: item.ref.flatMap { ref in
                    EntityKey(rawValue: ref.entityKind).map {
                        Reference(entity: $0, id: ref.entityId, name: item.label)
                    }
                },
                inherited: item.inherited)
        }
    }

    package static func text(
        in raw: JSONValue, field: FieldDescriptor, surface: String, aligned: Bool = false
    ) -> String? {
        if field.detailRenderer == .productExternalIds,
            let value = field.surfaceValue(in: raw, surface: surface)
        {
            let identifiers = IdentifierPresentation.grouped(value).map(\.text)
            return identifiers.isEmpty ? nil : identifiers.joined(separator: "\n")
        }
        if field.detailRenderer == .productPrimaryGtin,
            let value = field.surfaceValue(in: raw, surface: surface)?.stringValue
        {
            let isbn = ScanCodes.isbnFromGtin(value)
            return isbn.map { "ISBN-13: \($0) (GTIN: \(value))" } ?? "GTIN: \(value)"
        }
        // A declared server-composed sentence is the whole detail answer: the structure behind it
        // is never re-worded here, and with no sentence the row is empty.
        if surface == "detail", field.detailLabelPath != nil { return field.detailLabel(in: raw) }
        let base = text(field.surfaceValue(in: raw, surface: surface), field: field, aligned: aligned)
        if surface == "detail",
            let subtext = sourceMoneySubtext(in: raw, field: field, includeRate: true)
        {
            if let base { return "\(base) (\(subtext))" }
            return subtext
        }
        return base
    }

    /// Original-currency subtext for a foreign-denominated Purchase (`statedTotal`) or Expense (`cost`).
    package static func sourceMoneySubtext(
        in raw: JSONValue, field: FieldDescriptor, includeRate: Bool = false
    ) -> String? {
        guard let currency = raw["sourceCurrency"]?.stringValue, !currency.isEmpty else { return nil }
        let minorKey: String
        switch field.key {
        case "statedTotal", "expenseTotal": minorKey = "sourceStatedTotalMinor"
        case "cost": minorKey = "sourceCostMinor"
        default: return nil
        }
        guard let minorDouble = number(raw[minorKey]) else { return nil }
        let minor = Int64(minorDouble.rounded())
        var parts = [SourceMoneyFormat.formatMinor(minor, currency: currency)]
        if field.key == "statedTotal" || field.key == "expenseTotal" {
            let fxStatus = raw["fxStatus"]?.stringValue
            if fxStatus == "estimated" {
                parts.append("Est.")
            }
            if includeRate, let fxRate = number(raw["fxRate"]), fxRate > 0 {
                parts.append(SourceMoneyFormat.formatRate(fxRate, sourceCurrency: currency))
            }
        }
        return parts.joined(separator: " · ")
    }

    package static func text(_ value: JSONValue?, field: FieldDescriptor, aligned: Bool = false) -> String? {
        // Presence answers "is there one", as web's `presence` format: absent is a clear "no".
        if field.format == "presence" {
            let present: Bool
            switch value {
            case .bool(let flag): present = flag
            case .string(let string): present = !string.isEmpty
            case .array(let items): present = !items.isEmpty
            default: present = false
            }
            let code = present ? "yes" : "no"
            return field.valueOptions?.first { $0.value == code }?.label ?? (present ? "Yes" : "No")
        }
        guard let value, value != .null else { return nil }
        if field.kind == .dateRange {
            return dateRange(value, semantics: field.dateRangeSemantics)
        }
        switch field.format {
        case "currency", "signedCurrency": return money(value, aligned: aligned)
        case "plainDate": return value.stringValue.map { ValueFormat.plainDate($0) }
        case "timestamp": return date(value)
        case "amount": return amount(value)
        // A raw byte count reads as "2.4 MB", and a count groups its digits.
        case "bytes":
            if let number = number(value) { return Int64(number).formatted(.byteCount(style: .file)) }
        case "count":
            if let number = number(value) { return ValueFormat.count(number) }
        case "resolvedList":
            let labels = resolvedItems(value).map(\.label)
            return labels.isEmpty ? field.emptyLabel : labels.joined(separator: ", ")
        case "external-link":
            if let string = value.stringValue { return string.isEmpty ? nil : string }
            if let number = number(value) { return ValueFormat.number(number) }
            return nil
        default: break
        }
        switch value {
        case .null: return nil
        case .string(let string):
            if string.isEmpty { return nil }
            if field.kind == .date { return ValueFormat.plainDate(string) }
            if field.kind == .timestamp { return date(value) ?? string }
            if field.kind == .enum { return enumLabel(string, field: field) }
            // A non-enum field (a nested kind, a derived status) names its choices in `valueOptions`.
            return field.optionLabel(for: value) ?? string
        case .number(let number): return ValueFormat.number(number)
        case .bool(let flag): return flag ? "Yes" : "No"
        case .array(let items):
            if items.isEmpty { return nil }
            if items.allSatisfy({ $0.stringValue != nil }) {
                return items.compactMap(\.stringValue).joined(separator: ", ")
            }
            return "\(items.count) item\(items.count == 1 ? "" : "s")"
        case .object:
            return amount(value)
        }
    }

    /// A `reference` field's target read off the row: the id (`raw[key]`, or the nested
    /// `raw[stem].id` a list projection embeds instead) and its projected name when present.
    package static func reference(in raw: JSONValue, field: FieldDescriptor, surface: String = "detail")
        -> Reference?
    {
        guard let target = field.reference, !target.multiple else { return nil }
        let stem = field.key.hasSuffix("Id") ? String(field.key.dropLast(2)) : field.key
        if let id = FieldEnvelopePresentation.readValue(in: raw, field: field, surface: surface)?
            .stringValue, !id.isEmpty
        {
            return Reference(
                entity: target.entity, id: id,
                name: FieldEnvelopePresentation.referenceName(in: raw, field: field, effectiveID: id),
                emoji: raw[stem + "Emoji"]?.stringValue ?? raw[stem]?["emoji"]?.stringValue)
        }
        // A governed field's nested projection may name the stored target, not the effective one.
        if FieldEnvelope.of(raw, field: field) != nil { return nil }
        if let nested = raw[stem], let id = nested["id"]?.stringValue, !id.isEmpty {
            return Reference(
                entity: target.entity, id: id, name: nested["name"]?.stringValue,
                emoji: nested["emoji"]?.stringValue)
        }
        return nil
    }

    package static func enumLabel(_ raw: String, field: FieldDescriptor) -> String {
        (field.controlOptions ?? field.valueOptions)?.first { $0.value == raw }?.label ?? raw
    }

    package static func optionColor(in raw: JSONValue, field: FieldDescriptor, surface: String) -> String? {
        option(in: raw, field: field, surface: surface)?.color
    }

    /// The declared option the row's value names, with its color, role and glyph.
    package static func option(in raw: JSONValue, field: FieldDescriptor, surface: String) -> LabeledOption? {
        let value = field.surfaceValue(in: raw, surface: surface)
        guard let code = value?.stringValue else { return nil }
        return (field.controlOptions ?? field.valueOptions)?.first { $0.value == code }
    }

    // MARK: - Value readers

    package static func number(_ value: JSONValue?) -> Double? {
        if let double = value?.doubleValue { return double }
        if let string = value?.stringValue { return Double(string) }
        return nil
    }

    /// Money as prose (`$2,270`), or, `aligned` in a digit-aligned column, with fixed cents.
    package static func money(_ value: JSONValue?, aligned: Bool = false) -> String? {
        guard let amount = number(value) else { return nil }
        return aligned ? ValueFormat.columnCurrency(amount) : ValueFormat.currency(amount)
    }

    /// `{ value, unit }` is Cubby's amount shape; a bare number means units. Rendered by the
    /// recipebridge unit formatter the web calls as WASM.
    package static func amount(_ value: JSONValue?) -> String? {
        guard let value else { return nil }
        if let amount = number(value["value"]) {
            return ValueFormat.amount(
                unit: value["unit"]?.stringValue, value: amount,
                upperValue: number(value["upperValue"]) ?? number(value["upper_value"]))
        }
        if let amount = number(value) { return ValueFormat.amount(unit: nil, value: amount) }
        return nil
    }

    package static func dateRange(_ value: JSONValue, semantics: String?) -> String? {
        func day(_ key: String) -> String? {
            value[key]?.stringValue.map { ValueFormat.plainDate($0) }
        }
        switch (day("start"), day("end")) {
        case (let start?, let end?): return start == end ? start : "\(start) – \(end)"
        case (let start?, nil): return semantics == "deadline" ? start : "From \(start)"
        case (nil, let end?): return "Through \(end)"
        case (nil, nil): return nil
        }
    }

    package static func date(_ value: JSONValue?) -> String? {
        guard let string = value?.stringValue else { return nil }
        return formattedDate(string)
    }

    package static func formattedDate(_ string: String) -> String? {
        DatePresentation.absolute(of: string)
    }

    package static func dateValue(in raw: JSONValue, field: FieldDescriptor, surface: String) -> String? {
        guard
            field.kind == .date || field.kind == .timestamp || field.format == "plainDate"
                || field.format == "timestamp"
        else { return nil }
        let value = field.surfaceValue(in: raw, surface: surface)
        guard let string = value?.stringValue, DatePresentation.isDate(string) else { return nil }
        return string
    }
}
