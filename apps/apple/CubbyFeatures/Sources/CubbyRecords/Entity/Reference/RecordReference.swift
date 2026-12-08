import CubbyAppCore
import CubbyKit
import Foundation

/// One record named from another: what a link or chip needs to label, mark and open it. A
/// reference never labels itself with its raw code; a missing name reads as the entity's
/// "Linked product" phrase, as on web.
package struct RecordReference: Hashable {
    package enum State: Hashable {
        /// A record that exists: links to its detail.
        case live
        /// The record this screen already shows: drawn as text, never a link to itself.
        case current
        /// A deleted record: struck through, not a link.
        case deleted
        /// Merged into `survivor`: links to the survivor.
        case merged(survivor: String)
    }

    package let entity: EntityKey
    package let id: String
    package var title: String?
    /// The shared part of `title` (a vendor, an owner): cut from the title and drawn muted after.
    package var qualifier: String?
    package var emoji: String?
    package var imageURL: URL?
    package var state: State = .live

    package init(
        entity: EntityKey, id: String, title: String? = nil, qualifier: String? = nil,
        emoji: String? = nil, imageURL: URL? = nil, state: State = .live
    ) {
        self.entity = entity
        self.id = id
        self.title = title
        self.qualifier = qualifier
        self.emoji = emoji
        self.imageURL = imageURL
        self.state = state
    }

    package init(_ reference: EntityFieldValue.Reference, state: State = .live) {
        self.init(
            entity: reference.entity, id: reference.id, title: reference.name, emoji: reference.emoji,
            state: state)
    }

    /// The record a link opens: the survivor of a merge, otherwise this one.
    package var targetID: String {
        if case .merged(let survivor) = state { return survivor }
        return id
    }

    package var route: Route { .entityDetail(entity, id: targetID) }

    package var opens: Bool {
        switch state {
        case .live, .merged: true
        case .current, .deleted: false
        }
    }

    /// The name as given, unless it is empty or only the record's own code.
    private var givenTitle: String? {
        guard let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty,
            title != id, title != targetID
        else { return nil }
        return title
    }

    /// What the reference reads as: its name less a repeated qualifier, never its code.
    package var label: String {
        guard let givenTitle else { return EntityCatalog[entity].linkedRecordLabel }
        return RecordIdentityText.titleWithoutQualifier(givenTitle, qualifier: qualifier)
    }

    /// The muted qualifier, unless the label already says it ("Amazon · Amazon").
    package var shownQualifier: String? {
        RecordIdentityText.distinctQualifier(qualifier, title: label)
    }

    /// The code "Copy shortcode" copies; nil for an entity without shortcodes (USDA foods).
    package var shortcode: String? {
        EntityCatalog[entity].shortcodePrefix == nil ? nil : targetID
    }

    package var accessibilityLabel: String {
        let kind = EntityCatalog[entity].singular
        let base = [label, shownQualifier].compactMap { $0 }.joined(separator: ", ")
        switch state {
        case .live, .current: return "\(base), \(kind)"
        case .deleted: return "\(base), deleted \(kind.lowercased())"
        case .merged: return "\(base), merged \(kind.lowercased())"
        }
    }
}
