import CubbyKit
import Foundation

/// What `PhotoRelatedCreateEditor`'s create form renders and prefills for a photo destination,
/// shared with `PhotoImportManifest`, which stages a create without opening the editor.
package enum PhotoCreateForm {
    /// Whether the create form would show `field` at all: hidden when a manifest binding already
    /// supplies its value from a *known* record. Source-id bindings hide only when a
    /// real source row is known (`createRelated`) — `createSelf` never has such bindings by schema,
    /// and `createTarget`'s reference is only a typed id, so those fields stay open for the user to
    /// fill in directly. Shared with `PhotoImportManifest.chooseSourceRecord`'s auto-resolve, which
    /// needs the full create form's rendered-field roster without instantiating the editor.
    package static func renders(
        _ field: FieldDescriptor, bindings: [PhotoCreateBinding], source: EntityRow?,
        captureDate: Date?
    ) -> Bool {
        if PhotoImportCatalog.imageFieldKeys.contains(field.key) { return false }
        for binding in bindings where binding.field == field.key {
            switch binding.source {
            case .sourceField:
                if let source,
                    PhotoImportManifest.nonNullSourceFieldValue(binding: binding, source: source) != nil
                {
                    return false
                }
            case .captureDate:
                if captureDate != nil { return false }
            case .constant:
                return false
            case .sourceId, .sourceIdList, .relationItems:
                if source != nil { return false }
            }
        }
        guard field.controlKind == .specialized else { return true }
        return field.reference != nil || field.format == "amount" || field.kind == .textArray
    }

    package static func createPrefill(
        bindings: [PhotoCreateBinding], source: EntityRow?, captureDate: Date?
    ) -> [String: JSONValue] {
        var result: [String: JSONValue] = [:]
        for binding in bindings {
            switch binding.source {
            case .sourceId:
                guard let source else { continue }
                result[binding.field] = .string(source.id)
            case .sourceIdList:
                guard let source else { continue }
                result[binding.field] = .array([.string(source.id)])
            case .sourceField:
                guard let source,
                    let value = PhotoImportManifest.nonNullSourceFieldValue(
                        binding: binding, source: source)
                else { continue }
                result[binding.field] = value
            case .captureDate:
                if let captureDate {
                    result[binding.field] = .string(HouseholdDay.string(for: captureDate))
                }
            case .constant:
                if let json = binding.constantJSON,
                    let data = json.data(using: .utf8),
                    let value = try? JSONDecoder().decode(JSONValue.self, from: data)
                {
                    result[binding.field] = value
                }
            case .relationItems:
                guard let source, let itemField = binding.itemField else { continue }
                result[binding.field] = .array([.object([itemField: .string(source.id)])])
            }
        }
        return result
    }

    package static func createPrefill(
        option: PhotoDestinationOption, source: EntityRow?, captureDate: Date?
    ) -> [String: JSONValue] {
        createPrefill(bindings: option.route.bindings, source: source, captureDate: captureDate)
    }

    /// True when every field the create form would show (`renders`) permits omission, is nullable,
    /// or is seeded with a default (`initial`). `chooseSourceRecord`'s auto-resolve (and the "New
    /// <entity>" row's `createSelf` case) stages such a create directly instead of opening this
    /// editor for fields a person would just accept. Not used for `createTarget`, which always
    /// opens the editor — the reference choice needs a person regardless.
    package static func hasOnlyOptionalFields(
        option: PhotoDestinationOption, source: EntityRow?, captureDate: Date?
    ) -> Bool {
        let bindings = option.route.bindings
        return option.descriptor.fields
            .filter { $0.controlKind != nil && $0.inCreate }
            .filter { renders($0, bindings: bindings, source: source, captureDate: captureDate) }
            .allSatisfy { field in
                // A capture-date-bound field renders (i.e. shows in the form) only when there is
                // no capture date to prefill it with (A1) — that field is never "optional" just
                // because its schema default is `initial: "today"`; it needs a real photo date.
                if captureDate == nil,
                    bindings.contains(where: { $0.field == field.key && $0.source == .captureDate })
                {
                    return false
                }
                return !field.requiredOnCreate || field.nullable || field.initial != nil
            }
    }
}
