import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// A manifest-owned explanation affordance shared by every generated detail field. On Mac,
/// resting the pointer on it reads the value and where it came from, and a click opens the
/// inspector; on touch the row's long press does.
package struct FieldExplanationLabel: View {
    let field: FieldDescriptor
    let subject: EntityRef
    var labelOverride: String? = nil
    var emptyLabel = false
    var surface = "detail"
    var iconOnly = false
    /// The record the value is read from, so the pointer's help can name it.
    var raw: JSONValue? = nil
    /// False where the label already has a click of its own (a disclosure).
    var opensOnClick = true
    package init(
        field: FieldDescriptor, subject: EntityRef, labelOverride: String? = nil, emptyLabel: Bool = false,
        surface: String = "detail", iconOnly: Bool = false, raw: JSONValue? = nil,
        opensOnClick: Bool = true
    ) {
        self.field = field
        self.subject = subject
        self.labelOverride = labelOverride
        self.emptyLabel = emptyLabel
        self.surface = surface
        self.iconOnly = iconOnly
        self.raw = raw
        self.opensOnClick = opensOnClick
    }

    package var body: some View {
        let displayed = raw.flatMap { FieldEnvelope.of($0, field: field) }
        Text(iconOnly ? "" : (labelOverride ?? field.label))
            .foregroundStyle(emptyLabel ? .secondary : .primary)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier(
                "field.explanation.\(subject.entity.rawValue).\(subject.id).\(field.key)"
            )
            #if os(macOS)
                .modifier(
                    FieldExplanationPresenter(
                        field: field, subject: subject, surface: surface, opensOnClick: opensOnClick,
                        displayed: displayed)
                )
                .help(reading)
            #else
                .modifier(
                    FieldExplanationPresenter(
                        field: field, subject: subject, surface: surface, displayed: displayed))
            #endif
    }

    /// The actual value, who decided it, then what the field means.
    private var reading: String {
        let envelope = raw.flatMap { FieldEnvelope.of($0, field: field) }
        let value =
            raw.flatMap { EntityFieldValue.text(in: $0, field: field, surface: surface) }
            ?? envelope?.emptyLabel(field: field)
        let state = envelope?.state(field: field).label
        return [
            [value, state].compactMap { $0 }.joined(separator: " · "),
            field.explanation?.description ?? field.label,
        ].filter { !$0.isEmpty }.joined(separator: "\n")
    }
}

/// Structured evidence remains readable at accessibility text sizes.
struct ExplanationEvidenceValue: View {
    let value: JSONValue
    var property: String? = nil
    var hidesByteIdentity = false
    var subjectKey: String? = nil

    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .caption) private var labelWidth: CGFloat = 102

    var body: some View { content(value) }

    private func needsRow(_ item: JSONValue) -> Bool {
        switch item {
        case .object(let fields): !fields.isEmpty
        case .array(let items): !items.isEmpty
        case .string(let text): text.count > 32 || text.contains("\n") || text.hasPrefix("http")
        default: false
        }
    }

    private func checkOutcome(_ item: JSONValue) -> (CubbyIcon, String, Color)? {
        guard property == "checks" else { return nil }
        switch item.stringValue {
        case "pass": return (.check, "Passed", CubbyTokens.positive)
        case "gap": return (.warning, "Gap", CubbyTokens.warningInk)
        case "excepted": return (.excluded, "Exempt", CubbyTokens.graphiteSecondary)
        case "not_applicable": return (.decrement, "Not applicable", CubbyTokens.graphiteSecondary)
        default: return nil
        }
    }

    private func factLabel(_ key: String) -> String {
        let prefix = (subjectKey ?? "") + "_"
        let name =
            property == "checks" && subjectKey != nil && key.hasPrefix(prefix)
            ? String(key.dropFirst(prefix.count)) : key
        return FieldKeyWords.spaced(name).capitalized
    }

    private func fact(_ key: String, _ item: JSONValue, fullWidth: Bool) -> some View {
        let stack = fullWidth || typeSize.isAccessibilitySize
        let layout =
            stack
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm))
        return layout {
            Text(factLabel(key))
                .font(.caption).foregroundStyle(.secondary)
                .frame(width: stack ? nil : labelWidth, alignment: .leading)
            if let (symbol, label, ink) = checkOutcome(item) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    Image(symbol).cubbyIconSlot(relativeTo: .caption).accessibilityHidden(true)
                    Text(label)
                }
                .font(.caption)
                .foregroundStyle(ink)
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                ExplanationEvidenceValue(
                    value: item, property: key, hidesByteIdentity: hidesByteIdentity, subjectKey: subjectKey
                )
                .font(.callout)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .contain)
    }

    private func content(_ value: JSONValue) -> AnyView {
        switch value {
        case .null: return AnyView(Text("None").foregroundStyle(.secondary))
        case .bool(let value): return AnyView(Text(value ? "Yes" : "No"))
        case .number(let value):
            return AnyView(
                Text(property == "amount" ? value.usd : ValueFormat.number(value))
                    .monospacedDigit())
        case .string(let value):
            if let entity = EntityCatalog.descriptor(forShortcode: value) {
                return AnyView(RecordReferenceLink(ref: RecordReference(entity: entity.key, id: value)))
            }
            if let url = URL(string: value), ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
                return AnyView(Link(value, destination: url))
            }
            return AnyView(Text(value.replacingOccurrences(of: "_", with: " ")).textSelection(.enabled))
        case .array(let values):
            if values.isEmpty { return AnyView(Text("None").foregroundStyle(.secondary)) }
            return AnyView(
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    ForEach(Array(values.enumerated()), id: \.offset) { index, item in
                        if index > 0 { Divider() }
                        ExplanationEvidenceValue(
                            value: item, hidesByteIdentity: hidesByteIdentity, subjectKey: subjectKey)
                    }
                })
        case .object(let values):
            let identifier = values["id"]?.stringValue
            let entity = identifier.flatMap { EntityCatalog.descriptor(forShortcode: $0) }
            let keys = values.keys.filter {
                (!hidesByteIdentity || $0 != "contentHash")
                    && (entity == nil || ($0 != "id" && $0 != "name"))
            }.sorted { lhs, rhs in
                if property == "checks" {
                    let left = values[lhs]?.stringValue == "gap"
                    let right = values[rhs]?.stringValue == "gap"
                    if left != right { return left }
                }
                return lhs < rhs
            }
            if keys.isEmpty && entity == nil { return AnyView(Text("None").foregroundStyle(.secondary)) }
            let short = keys.filter { !needsRow(values[$0] ?? .null) }
            let wide = keys.filter { needsRow(values[$0] ?? .null) }
            return AnyView(
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    if let identifier, let entity {
                        RecordReferenceLink(
                            ref: RecordReference(
                                entity: entity.key, id: identifier, title: values["name"]?.stringValue))
                    }
                    if !short.isEmpty {
                        LazyVGrid(
                            columns: [GridItem(.adaptive(minimum: 268), spacing: 16, alignment: .topLeading)],
                            alignment: .leading, spacing: CubbyTokens.Space.xs
                        ) {
                            ForEach(short, id: \.self) { key in
                                fact(key, values[key] ?? .null, fullWidth: false)
                            }
                        }
                    }
                    ForEach(wide, id: \.self) { key in
                        fact(key, values[key] ?? .null, fullWidth: true)
                    }
                })
        }
    }

}
