import CubbyKit
import Foundation
import Observation

struct InventoryShelfQuery: Hashable {
    var savedViewID: String?
    var scope: InventoryShelfScope?
    var text = ""
    var maker: String?
    var color: String?
    var type: String?
    var size: String?
    var tag: String?
    var category: String?
    var includeNearbyColors = false

    var hasFilters: Bool {
        maker != nil || color != nil || type != nil || size != nil || tag != nil || category != nil
    }

    mutating func clearFilters() {
        self = Self(savedViewID: savedViewID, scope: scope, text: text)
    }

    func input(offset: Int, limit: Int) -> InventoryShelfInput {
        .init(
            savedViewId: savedViewID,
            scope: scope,
            text: text.isEmpty ? nil : text,
            maker: maker,
            color: color,
            includeNearbyColors: includeNearbyColors,
            type: type,
            size: size,
            tag: tag,
            category: category,
            offset: offset,
            limit: limit
        )
    }

    static func input(for inventoryId: InventoryEntryCode, scope: InventoryShelfScope)
        -> InventoryShelfInput
    {
        // A correction can remove the record from its saved view while detail is still open.
        .init(scope: scope, inventoryId: inventoryId, limit: 1)
    }

    func fullList(savedView: SavedView?) -> InventoryShelfFullList {
        let descriptor = EntityCatalog[.inventory]
        var filters = descriptor.openingFilters(savedView: savedView, explicit: .init())
        var omitted: [String] = []

        if let scope {
            let ownerColumn = descriptor.filters.first { $0.columnId == "ownerLedgerPartyId" }
            if let ownerKey = ownerColumn?.wire.names.first,
                let owners = scope.inventoryShelfOwnerTokens
            {
                // A saved view can also require an independent owner filter, such as Unknown.
                let required = (filters[ownerKey] ?? []).filter {
                    $0 != FilterDescriptor.currentMemberToken && $0 != "@household"
                }
                let matching = required.isEmpty || scope == .all ? owners : required.filter(owners.contains)
                if !required.isEmpty, scope != .all, matching.isEmpty {
                    omitted.append("owner scope")
                } else {
                    filters.set(scope == .all ? required : matching, for: ownerKey)
                }
            } else {
                omitted.append("owner scope")
            }
        }

        if let category {
            // The generic category filter also includes descendants by default.
            if let key = descriptor.filters.first(where: { $0.columnId == "category" })?.wire.names.first {
                filters.set([category], for: key)
            } else {
                omitted.append("category")
            }
        }

        // Shelf search has its own indexing and matching rules. The generic list cannot
        // represent it, stock tags, or exact maker and garment facets.
        if !text.isEmpty { omitted.append("search") }
        if maker != nil { omitted.append("maker") }
        if color != nil || includeNearbyColors { omitted.append("color") }
        if type != nil { omitted.append("type") }
        if size != nil { omitted.append("size") }
        if tag != nil { omitted.append("stock tag") }
        return InventoryShelfFullList(filters: filters, omitted: omitted)
    }
}

struct InventoryShelfFullList {
    let filters: EntityFilterState
    let omitted: [String]
}

enum InventoryShelfFacet: String, CaseIterable, Identifiable {
    case category, maker, color, type, size, tag

    var id: String { rawValue }

    var title: String {
        switch self {
        case .category: "Category"
        case .maker: "Maker"
        case .color: "Color"
        case .type: "Type"
        case .size: "Size"
        case .tag: "Stock tag"
        }
    }

    var selection: WritableKeyPath<InventoryShelfQuery, String?> {
        switch self {
        case .category: \.category
        case .maker: \.maker
        case .color: \.color
        case .type: \.type
        case .size: \.size
        case .tag: \.tag
        }
    }

    func choices(in summary: InventoryShelfOut) -> [InventoryShelfFacetChoice] {
        switch self {
        case .category: summary.facets.categories
        case .maker: summary.facets.makers
        case .color: summary.facets.colors
        case .type: summary.facets.types
        case .size: summary.facets.sizes
        case .tag: summary.facets.tags
        }
    }
}

struct InventoryShelfBrowsePositions {
    struct Position {
        let id: InventoryEntryCode?
        let depth: Int
    }

    private var positions: [InventoryShelfQuery: Position] = [:]

    subscript(query: InventoryShelfQuery) -> Position? { positions[query] }

    mutating func save(_ query: InventoryShelfQuery, id: InventoryEntryCode?, depth: Int) {
        positions[query] = Position(id: id, depth: depth)
    }

    mutating func remove(_ query: InventoryShelfQuery) {
        positions.removeValue(forKey: query)
    }
}

@MainActor
@Observable
final class InventoryShelfBrowserModel {
    private static let pageSize = 40

    private(set) var loadedQuery: InventoryShelfQuery?
    private(set) var summary: InventoryShelfOut?
    private(set) var items: [InventoryShelfItem] = []
    private(set) var nextOffset: Int?
    private(set) var browsingDepth = 0
    private(set) var isLoading = false
    private(set) var isPaging = false
    private(set) var loadError: String?
    private(set) var failedQuery: InventoryShelfQuery?
    private(set) var pageError: String?

    private var requestSequence = 0

    func load(_ query: InventoryShelfQuery, client: CubbyClient, minimumDepth: Int? = nil) async {
        requestSequence += 1
        let sequence = requestSequence
        let depth = max(minimumDepth ?? (loadedQuery == query ? browsingDepth : 0), Self.pageSize)
        isLoading = true
        isPaging = false
        loadError = nil
        failedQuery = nil
        pageError = nil
        defer {
            if requestSequence == sequence { isLoading = false }
        }
        do {
            let first = try await client.inventoryShelf(query.input(offset: 0, limit: min(100, depth)))
            var loaded = first.items
            var offset = first.nextOffset
            while let next = offset, next < depth {
                try Task.checkCancellation()
                guard requestSequence == sequence else { return }
                let page = try await client.inventoryShelf(
                    query.input(offset: next, limit: min(100, depth - next)))
                loaded.append(contentsOf: page.items)
                offset = page.nextOffset.flatMap { $0 > next ? $0 : nil }
            }
            try Task.checkCancellation()
            guard requestSequence == sequence else { return }
            loadedQuery = query
            summary = first
            items = Self.unique(loaded)
            nextOffset = offset
            browsingDepth = offset ?? loaded.count
        } catch {
            guard requestSequence == sequence, !Task.isCancelled else { return }
            loadError = error.userMessage
            failedQuery = query
        }
    }

    func loadMore(_ query: InventoryShelfQuery, client: CubbyClient) async {
        guard loadedQuery == query, let offset = nextOffset, !isLoading, !isPaging else { return }
        let sequence = requestSequence
        isPaging = true
        pageError = nil
        defer {
            if requestSequence == sequence { isPaging = false }
        }
        do {
            let page = try await client.inventoryShelf(query.input(offset: offset, limit: Self.pageSize))
            try Task.checkCancellation()
            guard requestSequence == sequence else { return }
            items = Self.unique(items + page.items)
            nextOffset = page.nextOffset.flatMap { $0 > offset ? $0 : nil }
            browsingDepth = nextOffset ?? offset + page.items.count
        } catch {
            guard requestSequence == sequence, !Task.isCancelled else { return }
            pageError = error.userMessage
        }
    }

    private static func unique(_ rows: [InventoryShelfItem]) -> [InventoryShelfItem] {
        var seen: Set<InventoryEntryCode> = []
        return rows.filter { seen.insert($0.id).inserted }
    }

    static func replacementAnchor<ID: Hashable>(_ anchor: ID, before: [ID], after: [ID]) -> ID? {
        let available = Set(after)
        if available.contains(anchor) { return anchor }
        guard let index = before.firstIndex(of: anchor) else { return after.first }
        return before[index...].first(where: available.contains)
            ?? before[..<index].last(where: available.contains)
            ?? after.first
    }
}

nonisolated extension InventoryShelfScope {
    var inventoryShelfLabel: String {
        switch self {
        case .me: "Mine"
        case .household: "Shared"
        case .all: "All owners"
        case .mineAndShared: "Mine and shared"
        case .unrecognized: rawValue
        }
    }

    fileprivate var inventoryShelfOwnerTokens: [String]? {
        switch self {
        case .me: [FilterDescriptor.currentMemberToken]
        case .household: ["@household"]
        case .all: []
        case .mineAndShared: [FilterDescriptor.currentMemberToken, "@household"]
        case .unrecognized: nil
        }
    }
}

nonisolated func inventoryShelfTaggedQuantity(in groups: [InventoryTagGroup], tag: String) -> Double {
    groups.reduce(0) { quantity, group in
        group.tags.contains(tag) ? quantity + group.quantity : quantity
    }
}
