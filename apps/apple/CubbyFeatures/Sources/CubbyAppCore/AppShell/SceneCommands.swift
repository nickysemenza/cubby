import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

/// What the File menu's record commands (Open on Web ⌥⌘O, Copy Link ⇧⌘C, New ⌘N) act on in one
/// window: the record in front of the member, else the visible list.
package enum CommandTarget: Equatable {
    case record(RecordSelection)
    case list(EntityKey)

    package init?(route: Route) {
        switch route {
        case .entityDetail(let key, let id): self = .record(RecordSelection(key: key, id: id))
        case .entityList(let key, _, _): self = .list(key)
        default: return nil
        }
    }

    package var key: EntityKey {
        switch self {
        case .record(let record): record.key
        case .list(let key): key
        }
    }

    /// Lists open their web index (`/finance/expenses`), which shares the manifest `basePath`; native list
    /// filters have no web query contract, so the index opens unfiltered.
    package var webTarget: WebHandoff.Target {
        switch self {
        case .record(let record): .record(key: record.key, id: record.id)
        case .list(let key): .route(path: "/\(EntityCatalog[key].basePath)")
        }
    }
}

package extension Navigator {
    /// A pushed record or list wins over the column selection beneath it; sections without a
    /// record column (Today, Capture, Settings) have no target until something is pushed.
    var commandTarget: CommandTarget? {
        if let top = paths[section]?.last {
            return CommandTarget(route: top)
        }
        switch section {
        case .activity:
            switch selectedActivity {
            case .serverRun(let id): return .record(RecordSelection(key: .run, id: id))
            case .localActivity, nil: return nil
            }
        case .browse, .search:
            if let record = selectedRecords[section] { return .record(record) }
            return section == .browse ? browseKey.map(CommandTarget.list) : nil
        default:
            return nil
        }
    }
}

/// The plain text ⌘C puts on the pasteboard for a selected row or an open record: its shortcode,
/// or the title for entities identified by an external id (USDA foods).
package enum RecordCopyText {
    package static func text(key: EntityKey, id: String, title: String) -> String {
        EntityCatalog[key].shortcodePrefix == nil ? title : id
    }
}

/// Creatable entities for File › New, grouped like Browse: by domain, then singular name.
package enum NewRecordMenu {
    package static var groups: [(domain: AppDomain, descriptors: [EntityDescriptor])] {
        AppDomain.allCases.compactMap { domain in
            let descriptors = EntityCatalog.all
                .filter { $0.key.domain == domain && $0.key.nativeActions.contains(.create) }
                .sorted { $0.singular < $1.singular }
            return descriptors.isEmpty ? nil : (domain, descriptors)
        }
    }
}

/// Published by the Mac root for its window so menu commands act on the focused scene, not on
/// whichever window last set `AppModel.active`.
package struct SceneCommandActions {
    package let target: CommandTarget?
    package let create: (EntityKey) -> Void

    package init(target: CommandTarget?, create: @escaping (EntityKey) -> Void) {
        self.target = target
        self.create = create
    }
}

/// Published by the visible list with a primary search, so ⌘F filters the list in front of the
/// member instead of leaving it for global Search.
package struct ListSearchAction {
    package let plural: String
    package let focus: () -> Void

    package init(plural: String, focus: @escaping () -> Void) {
        self.plural = plural
        self.focus = focus
    }
}

/// Detail visibility belongs to the focused window and stays discoverable in the View menu.
package struct DetailVisibilityAction {
    package let isVisible: Bool
    package let isEnabled: Bool
    package let toggle: () -> Void

    package init(isVisible: Bool, isEnabled: Bool, toggle: @escaping () -> Void) {
        self.isVisible = isVisible
        self.isEnabled = isEnabled
        self.toggle = toggle
    }
}

package struct NewRecordRequest: Identifiable {
    package let id = UUID()
    package let key: EntityKey
    package let prefill: [String: JSONValue]

    package init(key: EntityKey, prefill: [String: JSONValue] = [:]) {
        self.key = key
        self.prefill = prefill
    }

    package static func taskDueToday(now: Date = .now) -> Self {
        Self(
            key: .task,
            prefill: ["due": .object(["start": .string(HouseholdDay.string(for: now)), "end": .null])])
    }
}

package extension FocusedValues {
    @Entry var sceneCommands: SceneCommandActions?
    @Entry var listSearch: ListSearchAction?
    @Entry var detailVisibility: DetailVisibilityAction?
}
