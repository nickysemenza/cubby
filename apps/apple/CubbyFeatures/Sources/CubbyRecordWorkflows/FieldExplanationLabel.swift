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

    var body: some View { content(value) }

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
            return AnyView(
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    ForEach(Array(values.enumerated()), id: \.offset) { _, item in
                        ExplanationEvidenceValue(value: item)
                    }
                })
        case .object(let values):
            let identifier = values["id"]?.stringValue
            let entity = identifier.flatMap { EntityCatalog.descriptor(forShortcode: $0) }
            return AnyView(
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    if let identifier, let entity {
                        RecordReferenceLink(
                            ref: RecordReference(
                                entity: entity.key, id: identifier, title: values["name"]?.stringValue))
                    }
                    ForEach(
                        values.keys.filter {
                            (!hidesByteIdentity || $0 != "contentHash")
                                && (entity == nil || ($0 != "id" && $0 != "name"))
                        }.sorted(),
                        id: \.self
                    ) { key in
                        if let item = values[key] {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(FieldKeyWords.spaced(key).capitalized)
                                    .font(.caption).foregroundStyle(.secondary)
                                ExplanationEvidenceValue(value: item, property: key).font(.callout)
                            }
                        }
                    }
                })
        }
    }

}
