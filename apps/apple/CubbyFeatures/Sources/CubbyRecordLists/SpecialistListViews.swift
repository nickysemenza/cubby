import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import Foundation
import Observation
import SwiftUI

/// The declared list slots native draws: one case per slot `packages/schemas/src/native-coverage.ts`
/// marks `implemented`, so the compiler holds the two together.
enum ListSlotRegistry {
    @MainActor
    static func view(
        _ slot: ImplementedListSlotID, client: CubbyClient, filters: EntityFilterState
    ) -> AnyView {
        switch slot {
        case .mealCalendar: calendar(.meal, filters: filters)
        case .taskCalendar: calendar(.task, filters: filters)
        case .projectCalendar: calendar(.project, filters: filters)
        case .expenseCalendar: calendar(.expense, filters: filters)
        case .plantingCalendar: calendar(.planting, filters: filters)
        case .locationGallery: AnyView(LocationGalleryListView(client: client, filters: filters))
        }
    }

    /// An entity's calendar is the household calendar locked to that entity's kind, narrowed to
    /// the records the list's filters match. It opens on the month.
    @MainActor
    private static func calendar(_ kind: CalendarEntryKind, filters: EntityFilterState) -> AnyView {
        AppHooks.calendarSlot(CalendarRequest(period: .month, lockedKind: kind), filters)
    }
}

private func wire(_ value: some Encodable) -> JSONValue {
    (try? JSONValue(encoding: value)) ?? .null
}

// MARK: - location.gallery

/// Every location in tree order, each indented under its parent, so the hierarchy reads the
/// same in a Mac browser column as on iPhone. A type or filter narrows to matches, drawn flat
/// because their parents may not be listed.
///
/// It loads once per host and filters and keeps the list across a push and pop: returning from a
/// record re-fetches only when a mutation since touched a location.
struct LocationGalleryListView: View {
    let client: CubbyClient
    let filters: EntityFilterState
    @Environment(AppModel.self) private var appModel
    @State private var load = RetainedLoad<[Line]>(context: "Load specialist view")
    @State private var loadedKey: LoadKey?
    @State private var seenRevision = 0
    @State private var type = "all"
    @ScaledMetric(relativeTo: .subheadline) private var indent: CGFloat = 16

    private struct LoadKey: Hashable {
        let host: String
        let filters: EntityFilterState
    }

    private struct Line {
        let node: LocationTreeNode
        let depth: Int
    }

    private func locationType(_ node: LocationTreeNode) -> String? {
        FieldEnvelope(wire(node.fields.type))?.effectiveValue?.stringValue
    }

    private var key: LoadKey { LoadKey(host: appModel.host, filters: filters) }

    var body: some View {
        Group {
            // A failed refresh replaces the list too: a stale tree would misplace what moved.
            if let message = load.failure {
                LoadFailureView(title: "Couldn't load view", message: message) { await reload() }
            } else if let lines = load.value {
                list(lines)
            } else {
                LoadingIndicator.screen(label: "Loading locations")
            }
        }
        .task(id: key) {
            if loadedKey == key, load.value != nil, load.failure == nil { return }
            loadedKey = key
            seenRevision = appModel.entityMutationRevision
            await reload()
        }
        .task(id: appModel.entityMutationRevision) {
            let revision = appModel.entityMutationRevision
            guard revision > seenRevision else { return }
            seenRevision = revision
            guard loadedKey == key, appModel.entityMutationKeys.contains(.location) else { return }
            if load.failure == nil { await refresh() } else { await reload() }
        }
        .refreshControl { await reload() }
    }

    private func reload() async {
        load.reset()
        await refresh()
    }

    private func refresh() async {
        await load.refresh { [client, filters] in
            let tree = try await client.locationTree()
            var lines: [Line] = []
            func visit(_ node: LocationTreeNode, depth: Int) {
                lines.append(Line(node: node, depth: depth))
                for child in node.childNodes { visit(child, depth: depth + 1) }
            }
            for root in tree.roots { visit(root, depth: 0) }
            if filters.isEmpty { return lines }
            let matched = try await client.listAllIDs(EntityCatalog[.location], filters: filters)
            return lines.filter { matched.contains($0.node.id.rawValue) }
        }
    }

    private func list(_ lines: [Line]) -> some View {
        List {
            Picker("Type", selection: $type) {
                Text("All").tag("all")
                ForEach(Array(Set(lines.compactMap { locationType($0.node) })).sorted(), id: \.self) {
                    Text($0.capitalized).tag($0)
                }
            }
            ForEach(
                lines.filter { type == "all" || locationType($0.node) == type }, id: \.node.id
            ) { line in
                let node = line.node
                NavigationLink(value: Route.entityDetail(.location, id: node.id.rawValue)) {
                    CompactEntityRow(
                        title: node.name,
                        imageURL: node.coverImageURL,
                        symbol: EntityCatalog[.location].icon
                    ) {
                        HStack(spacing: CubbyTokens.Space.xs) {
                            // The fact reads only `dataQuality`; encoding the whole node would re-encode its
                            // subtree and inventory once per row.
                            EntityQualityFact(
                                key: .location, id: node.id.rawValue,
                                raw: .object([
                                    "fields": .object(["dataQuality": wire(node.fields.dataQuality)])
                                ]))
                            Text("\(node.totalItems) items · \(node.childNodes.count) sublocations")
                        }
                    }
                    .padding(
                        .leading, type == "all" && filters.isEmpty ? CGFloat(line.depth) * indent : 0)
                }
                .navigationLinkIndicatorVisibility(.hidden)
                .recordListRowInsets()
            }
        }
        .recordListStyle()
    }
}
