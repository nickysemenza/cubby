import CubbyKit

/// A reference picker scope emitted by the entity manifest. `ready == false`
/// means a declared dependent field is empty; callers must keep the picker
/// closed rather than widening the candidate query.
package nonisolated struct EntityPickerScope: Hashable, Sendable {
    package let filters: EntityFilterState
    package let ready: Bool

    package static let individualOwners = EntityPickerScope(
        filters: EntityFilterState(["kind": ["member", "guest"]]), ready: true)
}

enum EntityReferenceScope {
    static func pickerScope(
        field: FieldDescriptor, draft: [String: JSONValue]
    ) -> EntityPickerScope? {
        guard let reference = field.reference else { return nil }
        let bindings = reference.scope
        guard !bindings.isEmpty || !reference.filters.isEmpty else {
            return nil
        }
        var filters: [String: [String]] = [:]
        for filter in reference.filters {
            filters[filter.field] = filter.values
        }
        for binding in bindings {
            guard let value = draft[binding.sourceField],
                let strings = values(from: value),
                !strings.isEmpty
            else {
                return EntityPickerScope(filters: EntityFilterState(filters), ready: false)
            }
            filters[binding.targetField] = strings
        }
        return EntityPickerScope(filters: EntityFilterState(filters), ready: true)
    }

    private static func values(from value: JSONValue) -> [String]? {
        if let string = value.stringValue, !string.isEmpty { return [string] }
        return value.arrayValue?.compactMap(\.stringValue).filter { !$0.isEmpty }
    }
}
