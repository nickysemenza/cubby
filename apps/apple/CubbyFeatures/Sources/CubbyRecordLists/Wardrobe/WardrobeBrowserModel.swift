#if os(iOS)
    import CubbyKit
    import Foundation
    import Observation

    struct WardrobeQuery: Hashable {
        var scope: WardrobeScope = .me
        var text = ""
        var maker: String?
        var color: String?
        var type: String?
        var action: WardrobeAction?
        var includeNearbyColors = false

        var hasFilters: Bool {
            maker != nil || color != nil || type != nil || action != nil
        }

        mutating func clearFilters() {
            self = Self(scope: scope, text: text)
        }

        func input(offset: Int, limit: Int) -> WardrobeInput {
            .init(
                scope: scope,
                text: text.isEmpty ? nil : text,
                maker: maker,
                color: color,
                includeNearbyColors: includeNearbyColors,
                type: type,
                action: action,
                offset: offset,
                limit: limit
            )
        }

        static func input(for inventoryId: InventoryEntryCode, scope: WardrobeScope) -> WardrobeInput {
            var input = WardrobeInput(scope: scope, limit: 1)
            input.inventoryId = inventoryId
            return input
        }
    }

    struct WardrobeBrowsePositions {
        struct Position {
            let id: InventoryEntryCode?
            let depth: Int
        }

        private var positions: [WardrobeQuery: Position] = [:]

        subscript(query: WardrobeQuery) -> Position? { positions[query] }

        mutating func save(_ query: WardrobeQuery, id: InventoryEntryCode?, depth: Int) {
            positions[query] = Position(id: id, depth: depth)
        }

        mutating func remove(_ query: WardrobeQuery) {
            positions.removeValue(forKey: query)
        }
    }

    @MainActor
    @Observable
    final class WardrobeBrowserModel {
        private static let pageSize = 40

        private(set) var loadedQuery: WardrobeQuery?
        private(set) var summary: WardrobeOut?
        private(set) var items: [WardrobeItem] = []
        private(set) var nextOffset: Int?
        private(set) var isLoading = false
        private(set) var isPaging = false
        private(set) var loadError: String?
        private(set) var failedQuery: WardrobeQuery?
        private(set) var pageError: String?

        private var requestSequence = 0
        private var loadedThrough = 0

        var browsingDepth: Int { loadedThrough }

        func load(_ query: WardrobeQuery, client: CubbyClient, minimumDepth: Int? = nil) async {
            requestSequence += 1
            let sequence = requestSequence
            let depth = max(minimumDepth ?? (loadedQuery == query ? loadedThrough : 0), Self.pageSize)
            isLoading = true
            isPaging = false
            loadError = nil
            failedQuery = nil
            pageError = nil
            defer {
                if requestSequence == sequence { isLoading = false }
            }
            do {
                let first = try await client.wardrobe(query.input(offset: 0, limit: min(100, depth)))
                var loaded = first.items
                var offset = first.nextOffset
                while let next = offset, next < depth {
                    try Task.checkCancellation()
                    guard requestSequence == sequence else { return }
                    let page = try await client.wardrobe(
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
                loadedThrough = offset ?? loaded.count
            } catch {
                guard requestSequence == sequence, !Task.isCancelled else { return }
                loadError = error.userMessage
                failedQuery = query
            }
        }

        func loadMore(_ query: WardrobeQuery, client: CubbyClient) async {
            guard loadedQuery == query, let offset = nextOffset, !isLoading, !isPaging else { return }
            let sequence = requestSequence
            isPaging = true
            pageError = nil
            defer {
                if requestSequence == sequence { isPaging = false }
            }
            do {
                let page = try await client.wardrobe(query.input(offset: offset, limit: Self.pageSize))
                try Task.checkCancellation()
                guard requestSequence == sequence else { return }
                items = Self.unique(items + page.items)
                nextOffset = page.nextOffset.flatMap { $0 > offset ? $0 : nil }
                loadedThrough = nextOffset ?? offset + page.items.count
            } catch {
                guard requestSequence == sequence, !Task.isCancelled else { return }
                pageError = error.userMessage
            }
        }

        private static func unique(_ rows: [WardrobeItem]) -> [WardrobeItem] {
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

    nonisolated func wardrobeLabel(_ value: String) -> String {
        if value == "@unknown" { return "Unknown" }
        return value.replacingOccurrences(of: "_", with: " ")
            .replacingOccurrences(of: "-", with: " ").capitalized
    }

    nonisolated extension WardrobeScope {
        var wardrobeLabel: String {
            switch self {
            case .me: "My wardrobe"
            case .household: "Shared wardrobe"
            case .all: "All wardrobes"
            case .unrecognized: rawValue
            }
        }
    }
#endif
