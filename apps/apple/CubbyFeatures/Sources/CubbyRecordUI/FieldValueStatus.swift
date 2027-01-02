import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

// MARK: - Value marks

/// Published values retain their stale wording; unsupported states remain visible.
package struct FieldValueStatus: View {
    package let raw: JSONValue
    /// `nil` summarizes every envelope the row carries.
    package var field: FieldDescriptor? = nil

    package init(raw: JSONValue, field: FieldDescriptor? = nil) {
        self.raw = raw
        self.field = field
    }

    package static func envelopes(in raw: JSONValue, field: FieldDescriptor? = nil) -> [FieldEnvelope] {
        if let field { return FieldEnvelope.of(raw, field: field).map { [$0] } ?? [] }
        return raw["fields"]?.objectValue?.values.compactMap(FieldEnvelope.init) ?? []
    }

    package static func isUpdating(in raw: JSONValue, field: FieldDescriptor? = nil) -> Bool {
        envelopes(in: raw, field: field).contains(where: \.isUpdating)
    }

    package var body: some View {
        let envelopes = Self.envelopes(in: raw, field: field)
        if envelopes.contains(where: \.isUpdating) {
            Text(FieldEnvelopePresentation.staleLabel)
                .font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        let unsupported = envelopes.flatMap(\.unsupportedKinds)
        if !unsupported.isEmpty {
            Image(.unknown)
                .font(.caption)
                .foregroundStyle(CubbyTokens.warning)
                .help("Unsupported field state: \(unsupported.joined(separator: ", "))")
                .accessibilityLabel("Unsupported field state: \(unsupported.joined(separator: ", "))")
        }
    }
}

/// Where the shown value came from, per the result's own provenance: the inherited/default source
/// as a link when the server names one.
package struct FieldProvenanceCaption: View {
    let raw: JSONValue
    let field: FieldDescriptor

    package init(raw: JSONValue, field: FieldDescriptor) {
        self.raw = raw
        self.field = field
    }

    package static func spokenText(raw: JSONValue, field: FieldDescriptor) -> String? {
        guard let envelope = FieldEnvelope.of(raw, field: field) else { return nil }
        switch envelope.decision?.provenance {
        case .inherited(let source)?:
            return "Inherited from \(spokenSourceName(source))"
        case .default(let source)?:
            if let source {
                return "Default from \(spokenSourceName(source))"
            }
            return FieldEnvelope.defaultLabel(field: field)
        default:
            return nil
        }
    }

    private static func spokenSourceName(_ source: FieldEnvelope.Source) -> String {
        if let name = source.name, !name.isEmpty { return name }
        if let entity = source.entity { return "Linked \(EntityCatalog[entity].singular.lowercased())" }
        return "another record"
    }

    package var body: some View {
        if let envelope = FieldEnvelope.of(raw, field: field) {
            switch envelope.decision?.provenance {
            case .inherited(let source)?:
                sourceLine("Inherited from", source: source)
            case .default(let source)?:
                if let source {
                    sourceLine("Default from", source: source)
                } else {
                    Text(FieldEnvelope.defaultLabel(field: field)).font(.caption).foregroundStyle(.secondary)
                }
            default:
                EmptyView()
            }
        }
    }

    private func sourceLine(_ prefix: String, source: FieldEnvelope.Source) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
            Text(prefix).foregroundStyle(.secondary)
            if let entity = source.entity {
                // Never the raw code: an unnamed source reads as "Linked product". The caption sits
                // in rows that own a context menu, so it adds none of its own.
                RecordReferenceLink(
                    ref: RecordReference(entity: entity, id: source.entityID, title: source.name),
                    hasMenu: false)
            } else {
                Text(source.name ?? "another record").foregroundStyle(.secondary)
            }
        }
        .font(.caption)
    }
}
