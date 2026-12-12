import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import Foundation
import Observation
import SwiftUI

/// The load/phase seam every specialist layout (calendar, board, gallery) shares:
/// the manifest names the layout id, the layout supplies only its fetch and its rows.
@MainActor @Observable
private final class SpecialistLoader<Value> {
    enum Phase {
        case loading
        case ready(Value)
        case failed(String)
    }

    private(set) var phase: Phase = .loading
    private var filters = EntityFilterState()
    private var fetch: (@MainActor (EntityFilterState) async throws -> Value)?

    func load(
        filters: EntityFilterState, fetch: @escaping @MainActor (EntityFilterState) async throws -> Value
    ) async {
        self.filters = filters
        self.fetch = fetch
        phase = .loading
        do {
            phase = .ready(try await fetch(filters))
        } catch {
            Diagnostics.report(error, context: "Load specialist view")
            phase = .failed(error.userMessage)
        }
    }

    func reload() async {
        guard let fetch else { return }
        await load(filters: filters, fetch: fetch)
    }

    /// Re-fetches behind what is shown: a ready screen stays up until the new value lands.
    func refreshInPlace() async {
        guard let fetch else { return }
        guard case .ready = phase else { return await reload() }
        do {
            phase = .ready(try await fetch(filters))
        } catch  where error.isCancellation {
        } catch {
            Diagnostics.report(error, context: "Refresh specialist view")
            phase = .failed(error.userMessage)
        }
    }

    var isReady: Bool {
        if case .ready = phase { return true }
        return false
    }

    /// Runs a mutation, then re-fetches; a failure replaces the screen with the raw error.
    func perform(_ action: @MainActor () async throws -> Void) async {
        do {
            try await action()
            await reload()
        } catch {
            Diagnostics.report(error, context: "Update specialist view")
            phase = .failed(error.userMessage)
        }
    }
}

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

/// Loads once per host, filters and `reloadKey`, and keeps the value across a push and pop:
/// returning from a record re-fetches only when a mutation since touched `refreshKeys`.
private struct SpecialistLoadView<Value, Content: View>: View {
    private struct ReloadKey: Hashable {
        let host: String
        let filters: EntityFilterState
        let extra: AnyHashable
    }

    let loadingLabel: String
    let filters: EntityFilterState
    var reloadKey: AnyHashable = 0
    /// The entities whose mutation makes the shown value stale.
    var refreshKeys: Set<EntityKey> = []
    let fetch: @MainActor (EntityFilterState) async throws -> Value
    @ViewBuilder let content: (Value, SpecialistLoader<Value>) -> Content
    @Environment(AppModel.self) private var appModel
    @State private var loader = SpecialistLoader<Value>()
    @State private var loadedKey: ReloadKey?
    @State private var seenRevision = 0

    private var key: ReloadKey {
        ReloadKey(host: appModel.host, filters: filters, extra: reloadKey)
    }

    var body: some View {
        Group {
            switch loader.phase {
            case .loading:
                LoadingIndicator.screen(label: loadingLabel)
            case .failed(let message):
                LoadFailureView(title: "Couldn't load view", message: message) { await loader.reload() }
            case .ready(let value):
                content(value, loader)
            }
        }
        .task(id: key) {
            if loadedKey == key, loader.isReady { return }
            loadedKey = key
            seenRevision = appModel.entityMutationRevision
            await loader.load(filters: filters, fetch: fetch)
        }
        .task(id: appModel.entityMutationRevision) {
            let revision = appModel.entityMutationRevision
            guard revision > seenRevision else { return }
            seenRevision = revision
            guard loadedKey == key, !refreshKeys.isDisjoint(with: appModel.entityMutationKeys) else { return }
            await loader.refreshInPlace()
        }
        .refreshControl { await loader.reload() }
    }
}

private func wire(_ value: some Encodable) -> JSONValue {
    (try? JSONValue(encoding: value)) ?? .null
}

private extension Array where Element: Hashable {
    func uniqued() -> [Element] {
        Array(Set(self)).sorted { String(describing: $0) < String(describing: $1) }
    }
}

// MARK: - location.gallery

/// Every location in tree order, each indented under its parent, so the hierarchy reads the
/// same in a Mac browser column as on iPhone. A type or filter narrows to matches, drawn flat
/// because their parents may not be listed.
struct LocationGalleryListView: View {
    let client: CubbyClient
    let filters: EntityFilterState
    @State private var type = "all"
    @ScaledMetric(relativeTo: .subheadline) private var indent: CGFloat = 16

    private struct Line {
        let node: LocationTreeNode
        let depth: Int
    }

    private func locationType(_ node: LocationTreeNode) -> String? {
        FieldEnvelope(wire(node.fields.type))?.effectiveValue?.stringValue
    }

    var body: some View {
        SpecialistLoadView(
            loadingLabel: "Loading locations", filters: filters, refreshKeys: [.location],
            fetch: { filters in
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
        ) { lines, _ in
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
                            symbol: EntityCatalog[.location].sfSymbol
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
}
