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
        _ slot: ImplementedListSlotID,
        client: CubbyClient,
        filters: EntityFilterState,
        onClearOtherFilters: (@MainActor () -> Void)? = nil,
        onClearCategoryFilter: (@MainActor () -> Void)? = nil
    ) -> AnyView {
        switch slot {
        case .productCatalog:
            AnyView(
                ProductCatalogListSlotView(
                    filters: filters,
                    onClearOtherFilters: onClearOtherFilters,
                    onClearCategoryFilter: onClearCategoryFilter
                ))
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

// MARK: - product.catalog

/// Products › Catalog list slot: shows Catalog Home by default, drills inline into one category
/// with an `< All categories` bar, and displays a filter-override notice whenever search or
/// non-category filters are active on the Products list.
package struct ProductCatalogListSlotView: View {
    package let filters: EntityFilterState
    package let onClearOtherFilters: (@MainActor () -> Void)?
    package let onClearCategoryFilter: (@MainActor () -> Void)?

    @Environment(AppModel.self) private var appModel
    @State private var selectedCategory: CatalogHomeNode?

    package static let categorySentinels: Set<String> = [
        "__any__", "__none__", "__exact__", "__subtree__",
    ]

    package init(
        filters: EntityFilterState,
        onClearOtherFilters: (@MainActor () -> Void)? = nil,
        onClearCategoryFilter: (@MainActor () -> Void)? = nil
    ) {
        self.filters = filters
        self.onClearOtherFilters = onClearOtherFilters
        self.onClearCategoryFilter = onClearCategoryFilter
    }

    /// Removes category filter keys while leaving other filters intact (for `< All categories`).
    package static func clearingCategoryFilters(from filters: EntityFilterState) -> EntityFilterState {
        var next = filters
        for key in [
            "categoryFilter", "categoryExclude", "categoryPresenceFilter", "includeSubProductCategories",
        ] {
            next.set([], for: key)
        }
        return next
    }

    package static func singleCategoryID(from filters: EntityFilterState) -> String? {
        let included = (filters["categoryFilter"] ?? []).filter { !categorySentinels.contains($0) }
        let excluded = filters["categoryExclude"] ?? []
        let presence = filters["categoryPresenceFilter"] ?? []
        guard included.count == 1, excluded.isEmpty, presence.isEmpty else { return nil }
        return included.first
    }

    private var filterSingleCategoryID: String? {
        Self.singleCategoryID(from: filters)
    }

    private var activeCategoryID: String? {
        selectedCategory?.id ?? filterSingleCategoryID
    }

    private var hasOtherFilters: Bool {
        for (key, values) in filters.values where !values.isEmpty {
            if key == "categoryFilter" {
                if filterSingleCategoryID == nil
                    || values.contains(where: { Self.categorySentinels.contains($0) })
                {
                    return true
                }
                continue
            }
            if key == "includeSubProductCategories" { continue }
            return true
        }
        return false
    }

    package var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                if hasOtherFilters {
                    otherFiltersBanner
                }

                if let categoryID = activeCategoryID {
                    drilledCategoryView(categoryID: categoryID)
                } else {
                    CatalogHomeView(standalone: false) { category in
                        selectedCategory = category
                    }
                }
            }
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.vertical, CubbyTokens.Space.sm)
            .frame(maxWidth: 1120)
            .frame(maxWidth: .infinity)
        }
        .background(CubbyTokens.canvas)
        .accessibilityIdentifier("browse.product.catalogSlot")
    }

    private var otherFiltersBanner: some View {
        SheetCard(padding: CubbyTokens.Space.md) {
            HStack(alignment: .center, spacing: CubbyTokens.Space.md) {
                Text(
                    activeCategoryID != nil
                        ? "Catalog shows the whole category, not active search or other filters."
                        : "Catalog shows whole categories, not active search or other filters."
                )
                .font(.footnote)
                .foregroundStyle(CubbyTokens.foregroundSecondary)
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: CubbyTokens.Space.xs)
                if let onClearOtherFilters {
                    Button("Clear") {
                        onClearOtherFilters()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .frame(minHeight: CubbyTokens.hitTarget)
                    .accessibilityIdentifier("browse.product.catalog.clearFilters")
                }
            }
        }
    }

    private func drilledCategoryView(categoryID: String) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            HStack(spacing: CubbyTokens.Space.sm) {
                Button {
                    selectedCategory = nil
                    if filterSingleCategoryID != nil {
                        onClearCategoryFilter?()
                    }
                } label: {
                    Label("All categories", icon: .back)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(CubbyTokens.interaction)
                        .frame(minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("browse.product.catalog.allCategories")

                Spacer(minLength: CubbyTokens.Space.sm)

                if let selected = selectedCategory {
                    Button {
                        appModel.navigator.openRecord(
                            RecordSelection(key: .productCategory, id: selected.id))
                    } label: {
                        HStack(spacing: CubbyTokens.Space.xs) {
                            if let emoji = selected.emoji, !emoji.isEmpty {
                                Text(emoji).font(.caption)
                            }
                            Text(selected.name)
                                .font(.subheadline.weight(.semibold))
                                .lineLimit(1)
                            Image(.chevronRight)
                                .font(.caption2)
                        }
                        .foregroundStyle(CubbyTokens.foreground)
                        .frame(minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }

            CategoryCatalogView(
                categoryId: categoryID,
                groupOnly: selectedCategory?.groupOnly ?? false,
                subtreeProductCount: selectedCategory?.productCount,
                onSelectSubcategory: { child in
                    selectedCategory = child
                }
            )
        }
    }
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
                LoadFailureView(title: "view", message: message) { await reload() }
            } else if let lines = load.value {
                list(lines)
            } else {
                LoadingIndicator.screen(label: "Loading locations")
            }
        }
        .task(id: key) {
            if loadedKey == key, load.value != nil, load.failure == nil { return }
            loadedKey = key
            await reload()
        }
        .reloadsForEntityChanges(of: [.location]) {
            guard loadedKey == key else { return }
            if load.failure == nil { await refresh() } else { await reload() }
        }
        .reloadsForImageChanges { change in
            load.isLoading
                || load.value?.contains { change.showsChangedPicture($0.node.fields.displayImages) } == true
        } reload: {
            await refresh()
        }
        .refreshControl { if load.failure == nil { await refresh() } else { await reload() } }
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
        let types = Array(Set(lines.compactMap { locationType($0.node) })).sorted()
        let selected = types.contains(type) ? type : "all"
        return List {
            Picker("Type", selection: $type) {
                Text("All").tag("all")
                ForEach(types, id: \.self) {
                    Text($0.capitalized).tag($0)
                }
            }
            ForEach(
                lines.filter { selected == "all" || locationType($0.node) == selected }, id: \.node.id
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
                                key: .location,
                                raw: .object([
                                    "fields": .object(["dataQuality": wire(node.fields.dataQuality)])
                                ]))
                            Text("\(node.totalItems) items · \(node.childNodes.count) sublocations")
                        }
                    }
                    .padding(
                        .leading, selected == "all" && filters.isEmpty ? CGFloat(line.depth) * indent : 0)
                }
                .navigationLinkIndicatorVisibility(.hidden)
                .recordListRowInsets()
            }
        }
        .recordListStyle()
        .onChange(of: types, initial: true) {
            if !types.contains(type) { type = "all" }
        }
    }
}
