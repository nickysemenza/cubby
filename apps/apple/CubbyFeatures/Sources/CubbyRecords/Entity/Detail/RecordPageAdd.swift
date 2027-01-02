import CubbyAPI
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import Observation
import SwiftUI

/// One new record to draft from a record page's section.
struct RecordPageCreate: Identifiable, Equatable {
    var id: String { "\(sectionID):\(target.rawValue)" }
    let sectionID: String
    let target: EntityKey
    let prefill: [String: JSONValue]
    let createFields: [String]?
}

/// What choosing Add does. Every Add on a record page (a section's own button, a detail's More, a
/// Run's More) resolves here, so an editor opens only for the action the planner permitted.
enum RecordPageAdd: Equatable {
    case edit
    case create(RecordPageCreate)
    /// Nothing is created: the section shows with its descendants' records included.
    case includeDescendants(sectionID: String)
    case open(sectionID: String)

    /// Report and custom sections that draft a record without a relation seed: the optional field
    /// that holds this record's id (nil opens an unprefilled draft).
    private static let sectionSeeds: [String: String?] = [
        "productCategory.catalog": "categoryId",
        "ingredient.recipe-usages": nil,
        "product.prices": "productId",
        "place.place-outings": "placeId",
        "outing.outing-sets-attendance": "outingId",
    ]

    /// Whether this member may run `action`. `edit` is the server's word over what native can edit;
    /// a create needs the server's explicit yes, because the detail read answers for every create
    /// its page declares. Anything native does not know is no.
    static func allows(_ action: String, row: EntityRow, canEdit: Bool) -> Bool {
        let verdict = row.actionAvailability?.first { $0.id == action }?.enabled
        if action == "edit" { return canEdit && verdict != false }
        if action == "include-descendants" { return true }
        guard let target = createTarget(action) else { return false }
        return target.nativeActions.contains(.create) && verdict == true
    }

    /// `actions` are the ones the planner permitted for `section`, in its order.
    static func resolve(
        actions: [String], section: RecordPageSection, recordID: String,
        relationSections: [RelationSectionModel]
    ) -> RecordPageAdd {
        if actions.contains("edit") { return .edit }
        for target in actions.compactMap(createTarget) {
            if let relation = relationSections.first(where: { $0.id == section.id }),
                relation.target.key == target, relation.spec.plan.seed != nil
            {
                return .create(
                    RecordPageCreate(
                        sectionID: section.id, target: target, prefill: relation.createPrefill,
                        createFields: relation.createFields))
            }
            let seedKey: String? =
                switch section.body {
                case .custom(let id, _, _): id
                case .report(let slot, _): slot
                default: nil
                }
            if let seedKey, let seedEntry = sectionSeeds[seedKey] {
                let prefill: [String: JSONValue] =
                    if let field = seedEntry { [field: .string(recordID)] } else { [:] }
                return .create(
                    RecordPageCreate(
                        sectionID: section.id, target: target, prefill: prefill,
                        createFields: nil))
            }
        }
        return actions.contains("include-descendants")
            ? .includeDescendants(sectionID: section.id) : .open(sectionID: section.id)
    }

    private static func createTarget(_ action: String) -> EntityKey? {
        guard action.hasPrefix("create:") else { return nil }
        return EntityKey(rawValue: String(action.dropFirst("create:".count)))
    }
}

/// A record page's entries in its screen's More menu, and the one the member just chose. The
/// screen draws the menu; the page plans the entries and carries out the choice.
@MainActor
@Observable
final class RecordPageMenu {
    enum Choice: Equatable {
        case tab(String)
        case add(sectionID: String, actions: [String])
    }

    struct Entry: Equatable, Identifiable {
        let id: String
        let label: String
        let choice: Choice
    }

    var items: [DetailPagePlanner.MoreItem] = []
    var choice: Choice?

    var sections: [Entry] {
        items.compactMap { item in
            switch item {
            case .section(let id, let title): Entry(id: id, label: title, choice: .tab(id))
            case .all:
                Entry(id: RecordPageTabs.all, label: "All sections", choice: .tab(RecordPageTabs.all))
            case .add: nil
            }
        }
    }

    var adds: [Entry] {
        items.compactMap { item in
            guard case .add(let id, let title, let actions) = item else { return nil }
            let name = title.lowercased()
            return Entry(
                id: id,
                label: actions.allSatisfy { $0 == "include-descendants" }
                    ? "Show \(name) (descendants)" : "Add \(name)",
                choice: .add(sectionID: id, actions: actions))
        }
    }
}

/// The planned Sections and Add groups of a record page's More menu.
struct RecordPageMenuItems: View {
    let menu: RecordPageMenu

    var body: some View {
        if !menu.sections.isEmpty {
            Section("Sections") {
                ForEach(menu.sections) { entry in
                    Button(entry.label) { menu.choice = entry.choice }
                }
            }
        }
        if !menu.adds.isEmpty {
            Section("Add") {
                ForEach(menu.adds) { entry in
                    Button(entry.label, systemImage: CubbyIcon.add.systemName) {
                        menu.choice = entry.choice
                    }
                    .accessibilityIdentifier("recordPage.more.add.\(entry.id)")
                }
            }
        }
    }
}
