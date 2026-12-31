import CubbyAPI
import Foundation

// MARK: - Catalog Table Model

/// Sortable columns on a server-delivered catalog table (`product.catalog`).
public enum CatalogSortKey: Hashable, Sendable {
    case name
    case brand
    case color
    case finish
    case size
    case lastPrice
    case spec(String)

    public var specKey: String? {
        if case .spec(let key) = self { return key }
        return nil
    }
}

public enum CatalogSortDirection: String, Hashable, Sendable {
    case asc
    case desc
}

public struct CatalogSortState: Hashable, Sendable {
    public let key: CatalogSortKey
    public let direction: CatalogSortDirection

    public init(key: CatalogSortKey, direction: CatalogSortDirection) {
        self.key = key
        self.direction = direction
    }

    /// Standard 3-state sort cycle: unsorted -> ascending -> descending -> unsorted.
    public static func toggled(_ current: CatalogSortState?, column: CatalogSortKey) -> CatalogSortState? {
        guard let current, current.key == column else {
            return CatalogSortState(key: column, direction: .asc)
        }
        if current.direction == .asc {
            return CatalogSortState(key: column, direction: .desc)
        }
        return nil
    }
}

/// Active filter chips per spec column, color family, and exact size label (OR within a column, AND across columns).
public struct CatalogFilterState: Hashable, Sendable {
    public private(set) var selections: [String: Set<String>]
    public private(set) var colorFamilies: Set<ProductColorFamily>
    public private(set) var sizes: Set<String>

    public init(
        _ selections: [String: Set<String>] = [:],
        colorFamilies: Set<ProductColorFamily> = [],
        sizes: Set<String> = []
    ) {
        self.selections = selections.filter { !$0.value.isEmpty }
        self.colorFamilies = colorFamilies
        self.sizes = sizes
    }

    public var isEmpty: Bool { selections.isEmpty && colorFamilies.isEmpty && sizes.isEmpty }

    public var activeCount: Int {
        selections.values.reduce(colorFamilies.count + sizes.count) { $0 + $1.count }
    }

    public func isSelected(_ value: String, in columnKey: String) -> Bool {
        selections[columnKey]?.contains(value) ?? false
    }

    public mutating func toggle(columnKey: String, value: String) {
        var set = selections[columnKey] ?? []
        if set.remove(value) == nil {
            set.insert(value)
        }
        if set.isEmpty {
            selections.removeValue(forKey: columnKey)
        } else {
            selections[columnKey] = set
        }
    }

    public mutating func toggle(colorFamily: ProductColorFamily) {
        if colorFamilies.remove(colorFamily) == nil {
            colorFamilies.insert(colorFamily)
        }
    }

    public mutating func toggle(size: String) {
        if sizes.remove(size) == nil {
            sizes.insert(size)
        }
    }

    public mutating func clear() {
        selections = [:]
        colorFamilies = []
        sizes = []
    }
}

/// One visual item in a processed catalog table: a sibling group or color band, or a product row.
public enum CatalogDisplayEntry: Identifiable, Hashable, Sendable {
    case group(id: String, title: String, rowCount: Int)
    case row(
        row: ProductCatalogOutTablesItemRowsItem,
        inGroup: Bool,
        isLastInGroup: Bool,
        groupEndsBeforeUngrouped: Bool
    )

    public var id: String {
        switch self {
        case .group(let id, _, _): "group:\(id)"
        case .row(let row, _, _, _): "row:\(row.id.rawValue)"
        }
    }
}

public struct CatalogProcessedTable: Hashable, Sendable {
    public let totalRowCount: Int
    public let matchingRowCount: Int
    public let entries: [CatalogDisplayEntry]
}

// MARK: - Catalog Home Tree

/// Unified recursive category node converted from the 3-level generated `ProductCatalogHomeOut`.
public struct CatalogHomeNode: Identifiable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let emoji: String?
    public let parentId: String?
    public let groupOnly: Bool
    public let directProductCount: Int
    public let productCount: Int
    public let tableTitles: [String]
    public let coverUrls: [String]
    public let children: [CatalogHomeNode]

    public init(
        id: String,
        name: String,
        emoji: String? = nil,
        parentId: String? = nil,
        groupOnly: Bool = false,
        directProductCount: Int = 0,
        productCount: Int = 0,
        tableTitles: [String] = [],
        coverUrls: [String] = [],
        children: [CatalogHomeNode] = []
    ) {
        self.id = id
        self.name = name
        self.emoji = emoji
        self.parentId = parentId
        self.groupOnly = groupOnly
        self.directProductCount = directProductCount
        self.productCount = productCount
        self.tableTitles = tableTitles
        self.coverUrls = coverUrls
        self.children = children
    }

    public init(_ item: ProductCatalogHomeOutCategoriesItem) {
        self.init(
            id: item.id,
            name: item.name,
            emoji: item.emoji,
            parentId: item.parentId,
            groupOnly: item.groupOnly,
            directProductCount: item.directProductCount,
            productCount: item.productCount,
            tableTitles: item.tableTitles,
            coverUrls: item.coverUrls,
            children: item.children.map(CatalogHomeNode.init)
        )
    }

    public init(_ item: ProductCatalogHomeOutCategoriesItemChildrenItem) {
        self.init(
            id: item.id,
            name: item.name,
            emoji: item.emoji,
            parentId: item.parentId,
            groupOnly: item.groupOnly,
            directProductCount: item.directProductCount,
            productCount: item.productCount,
            tableTitles: item.tableTitles,
            coverUrls: item.coverUrls,
            children: item.children.map(CatalogHomeNode.init)
        )
    }

    public init(_ item: ProductCatalogHomeOutCategoriesItemChildrenItemChildrenItem) {
        self.init(
            id: item.id,
            name: item.name,
            emoji: item.emoji,
            parentId: item.parentId,
            groupOnly: item.groupOnly,
            directProductCount: item.directProductCount,
            productCount: item.productCount,
            tableTitles: item.tableTitles,
            coverUrls: item.coverUrls,
            children: []
        )
    }

    public var coverImageURLs: [URL] {
        coverUrls.compactMap(URL.init(string:))
    }

    public var totalTableCount: Int {
        tableTitles.count + children.reduce(0) { $0 + $1.totalTableCount }
    }

    public var nonEmptyLeafCategoryCount: Int {
        let nonEmptyChildren = children.filter { $0.productCount > 0 }
        if nonEmptyChildren.isEmpty {
            return productCount > 0 ? 1 : 0
        }
        let own = directProductCount > 0 ? 1 : 0
        return own + nonEmptyChildren.reduce(0) { $0 + $1.nonEmptyLeafCategoryCount }
    }
}

public struct CatalogHomeSubgroup: Identifiable, Hashable, Sendable {
    public let category: CatalogHomeNode
    public let tiles: [CatalogHomeNode]
    public var id: String { category.id }
}

public struct CatalogHomeSection: Identifiable, Hashable, Sendable {
    public let category: CatalogHomeNode
    public let tiles: [CatalogHomeNode]
    public let subgroups: [CatalogHomeSubgroup]
    public var id: String { category.id }
}

public struct CatalogHomeLayout: Hashable, Sendable {
    public let sections: [CatalogHomeSection]
    public let standalone: [CatalogHomeNode]

    public var isEmpty: Bool { sections.isEmpty && standalone.isEmpty }
}

// MARK: - Pure Client Presentation Operations

/// Pure client-side filtering, sorting, group-band layout, compact spec-pill promotion, and
/// Catalog Home section layout over server-delivered `product.catalog` / `product.catalogHome`
/// responses. Column deduplication, filter-chip eligibility/merging, letter-size ordering, and
/// group display titles live on the server (ADR 0040).
public enum CatalogTableModel {
    /// Hide the "Other" heading only when "Other" is the sole section in the category.
    public static func shouldHideHeading(
        tables: [ProductCatalogOutTablesItem],
        table: ProductCatalogOutTablesItem
    ) -> Bool {
        tables.count == 1 && table.id == "other"
    }

    /// Filter and sort one catalog table section using server-supplied `filterOption` and
    /// `sortValue` fields. Emits group bands only when unsorted and >= 2 matching rows share a group.
    /// Grouping by color replaces sibling groups with one band per main color family, and sorts
    /// within each band.
    public static func filterAndSort(
        table: ProductCatalogOutTablesItem,
        filters: CatalogFilterState,
        sort: CatalogSortState?,
        groupByColor: Bool = false
    ) -> CatalogProcessedTable {
        let filtered = table.rows.filter { rowMatchesFilters($0, filters: filters) }

        if groupByColor {
            let sorted =
                sort.map { sort in filtered.sorted { compareRows($0, $1, sort: sort) } } ?? filtered
            return CatalogProcessedTable(
                totalRowCount: table.rows.count,
                matchingRowCount: filtered.count,
                entries: colorGroupedEntries(sorted, table: table)
            )
        }

        if let sort {
            let sorted =
                filtered.count <= 1
                ? filtered
                : filtered.sorted { compareRows($0, $1, sort: sort) }
            return CatalogProcessedTable(
                totalRowCount: table.rows.count,
                matchingRowCount: sorted.count,
                entries: sorted.map {
                    .row(
                        row: $0, inGroup: false, isLastInGroup: false,
                        groupEndsBeforeUngrouped: false)
                }
            )
        }

        var groupCounts: [String: Int] = [:]
        for row in filtered {
            if let groupID = row.group?.id {
                groupCounts[groupID, default: 0] += 1
            }
        }

        func resolvedGroupID(_ row: ProductCatalogOutTablesItemRowsItem?) -> String? {
            guard let group = row?.group, (groupCounts[group.id] ?? 0) >= 2 else { return nil }
            return group.id
        }

        var entries: [CatalogDisplayEntry] = []
        entries.reserveCapacity(filtered.count)
        var activeGroupID: String?

        for index in filtered.indices {
            let row = filtered[index]
            let groupID = resolvedGroupID(row)
            let inGroup = groupID != nil

            if let groupID, let group = row.group {
                if activeGroupID != groupID {
                    activeGroupID = groupID
                    entries.append(
                        .group(id: groupID, title: group.title, rowCount: groupCounts[groupID] ?? 0)
                    )
                }
            } else {
                activeGroupID = nil
            }

            let nextRow = index + 1 < filtered.count ? filtered[index + 1] : nil
            let nextGroupID = resolvedGroupID(nextRow)
            let isLastInGroup = inGroup && nextGroupID != groupID
            let groupEndsBeforeUngrouped = isLastInGroup && nextRow != nil && nextGroupID == nil

            entries.append(
                .row(
                    row: row,
                    inGroup: inGroup,
                    isLastInGroup: isLastInGroup,
                    groupEndsBeforeUngrouped: groupEndsBeforeUngrouped
                ))
        }

        return CatalogProcessedTable(
            totalRowCount: table.rows.count,
            matchingRowCount: filtered.count,
            entries: entries
        )
    }

    /// True when color bands would bring at least two rows together.
    public static func canGroupByColor(_ table: ProductCatalogOutTablesItem) -> Bool {
        guard table.showColorColumn else { return false }
        let families = table.rows.compactMap(mainColorFamily)
        let distinct = Set(families).count
        return distinct > 1 && distinct < families.count
    }

    /// Bands in the order the server lists the table's families, else the palette's, so they stay
    /// put while filters and sorting change. Rows without a family come last.
    private static func colorGroupedEntries(
        _ rows: [ProductCatalogOutTablesItemRowsItem],
        table: ProductCatalogOutTablesItem
    ) -> [CatalogDisplayEntry] {
        var families: [ProductColorFamily] = []
        var seen = Set<ProductColorFamily>()
        let listed = table.colorFilter.map(\.family) + ProductColorFamily.allCases
        for family in listed + table.rows.compactMap(mainColorFamily)
        where seen.insert(family).inserted {
            families.append(family)
        }
        let byFamily = Dictionary(grouping: rows, by: mainColorFamily)
        let bands: [(id: String, title: String, rows: [ProductCatalogOutTablesItemRowsItem])] =
            families.map { ("color:\($0.rawValue)", $0.rawValue, byFamily[$0] ?? []) }
            + [("color:", "Other", byFamily[nil] ?? [])]
        let filled = bands.filter { !$0.rows.isEmpty }

        return filled.flatMap { band -> [CatalogDisplayEntry] in
            [.group(id: band.id, title: band.title, rowCount: band.rows.count)]
                + band.rows.enumerated().map { index, row in
                    .row(
                        row: row, inGroup: true, isLastInGroup: index == band.rows.count - 1,
                        groupEndsBeforeUngrouped: false)
                }
        }
    }

    private static func mainColorFamily(
        _ row: ProductCatalogOutTablesItemRowsItem
    ) -> ProductColorFamily? {
        row.color?.families.first
    }

    /// Leading spec pills for a compact Stacked Spec List row: promotes active filtered and
    /// sorted spec columns to the front, then fills up to `limit` with declared spec columns
    /// that carry a non-empty value on `row`.
    public static func promotedSpecColumns(
        for table: ProductCatalogOutTablesItem,
        row: ProductCatalogOutTablesItemRowsItem,
        filters: CatalogFilterState,
        sort: CatalogSortState?,
        limit: Int = 3
    ) -> [ProductCatalogOutTablesItemSpecColumnsItem] {
        guard limit > 0 else { return [] }
        let filled = table.specColumns.filter { column in
            guard let text = row.specs[column.key]?.text?.trimmingCharacters(in: .whitespacesAndNewlines)
            else { return false }
            return !text.isEmpty
        }
        guard !filled.isEmpty else { return [] }

        var prioritized: [ProductCatalogOutTablesItemSpecColumnsItem] = []
        var seen = Set<String>()

        if let sortSpecKey = sort?.key.specKey,
            let col = filled.first(where: { $0.key == sortSpecKey }),
            seen.insert(col.key).inserted
        {
            prioritized.append(col)
        }

        for col in filled where filters.selections[col.key]?.isEmpty == false {
            if seen.insert(col.key).inserted {
                prioritized.append(col)
            }
        }

        for col in filled where seen.insert(col.key).inserted {
            prioritized.append(col)
        }

        return Array(prioritized.prefix(limit))
    }

    /// Find one category node anywhere in the Catalog Home tree.
    public static func findHomeCategory(
        in categories: [CatalogHomeNode],
        id: String
    ) -> CatalogHomeNode? {
        for category in categories {
            if category.id == id { return category }
            if let nested = findHomeCategory(in: category.children, id: id) {
                return nested
            }
        }
        return nil
    }

    /// Group non-empty categories into Catalog Home sections, skipping empty categories at every
    /// depth and optionally filtering by category name or configured table titles.
    public static func buildHomeSections(
        from categories: [CatalogHomeNode],
        query: String = ""
    ) -> CatalogHomeLayout {
        let trimmedQuery = query.trimmingCharacters(in: .whitespacesAndNewlines)

        func matches(_ node: CatalogHomeNode) -> Bool {
            guard !trimmedQuery.isEmpty else { return true }
            if node.name.localizedCaseInsensitiveContains(trimmedQuery) { return true }
            return node.tableTitles.contains { $0.localizedCaseInsensitiveContains(trimmedQuery) }
        }

        var sections: [CatalogHomeSection] = []
        var standalone: [CatalogHomeNode] = []

        for root in categories where root.productCount > 0 {
            let rootMatches = matches(root)
            let nonEmptyChildren = root.children.filter { $0.productCount > 0 }

            if nonEmptyChildren.isEmpty {
                if rootMatches { standalone.append(root) }
                continue
            }

            var tiles: [CatalogHomeNode] = []
            var subgroups: [CatalogHomeSubgroup] = []

            if root.directProductCount > 0, rootMatches {
                tiles.append(
                    CatalogHomeNode(
                        id: root.id,
                        name: root.name,
                        emoji: root.emoji,
                        parentId: root.parentId,
                        groupOnly: root.groupOnly,
                        directProductCount: root.directProductCount,
                        productCount: root.directProductCount,
                        tableTitles: root.tableTitles,
                        coverUrls: root.coverUrls,
                        children: []
                    ))
            }

            for child in nonEmptyChildren {
                let childMatches = rootMatches || matches(child)
                let nonEmptyGrandchildren = child.children.filter { $0.productCount > 0 }
                if nonEmptyGrandchildren.isEmpty {
                    if childMatches { tiles.append(child) }
                } else {
                    var subTiles: [CatalogHomeNode] = []
                    if child.directProductCount > 0, childMatches {
                        subTiles.append(
                            CatalogHomeNode(
                                id: child.id,
                                name: child.name,
                                emoji: child.emoji,
                                parentId: child.parentId,
                                groupOnly: child.groupOnly,
                                directProductCount: child.directProductCount,
                                productCount: child.directProductCount,
                                tableTitles: child.tableTitles,
                                coverUrls: child.coverUrls,
                                children: []
                            ))
                    }
                    subTiles.append(
                        contentsOf: nonEmptyGrandchildren.filter { childMatches || matches($0) }
                    )
                    if !subTiles.isEmpty {
                        subgroups.append(CatalogHomeSubgroup(category: child, tiles: subTiles))
                    }
                }
            }

            if !tiles.isEmpty || !subgroups.isEmpty {
                sections.append(
                    CatalogHomeSection(category: root, tiles: tiles, subgroups: subgroups))
            }
        }

        return CatalogHomeLayout(sections: sections, standalone: standalone)
    }

    // MARK: - Private helpers

    private static func normalizedSizeKey(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let collapsed = raw.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return collapsed.isEmpty ? nil : collapsed.lowercased()
    }

    private static func rowMatchesFilters(
        _ row: ProductCatalogOutTablesItemRowsItem,
        filters: CatalogFilterState
    ) -> Bool {
        for (columnKey, selected) in filters.selections where !selected.isEmpty {
            let cell = row.specs[columnKey]
            let matchValue =
                cell?.filterOption
                ?? cell?.text?.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let matchValue, !matchValue.isEmpty else { return false }
            if !selected.contains(matchValue) { return false }
        }
        if !filters.sizes.isEmpty {
            let rowSize = normalizedSizeKey(row.specs["size"]?.text ?? row.size)
            guard let rowSize else { return false }
            let wanted = Set(filters.sizes.compactMap(normalizedSizeKey))
            if !wanted.contains(rowSize) { return false }
        }
        guard !filters.colorFamilies.isEmpty else { return true }
        return row.color.map { !filters.colorFamilies.isDisjoint(with: $0.families) } ?? false
    }

    private enum SortComparable {
        case empty
        case value(numeric: Double?, text: String)
    }

    private static func comparable(
        for row: ProductCatalogOutTablesItemRowsItem,
        key: CatalogSortKey
    ) -> SortComparable {
        switch key {
        case .name:
            let trimmed = row.name.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? .empty : .value(numeric: nil, text: trimmed)
        case .brand:
            let trimmed = row.brand?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return trimmed.isEmpty ? .empty : .value(numeric: nil, text: trimmed)
        case .color:
            guard let color = row.color else { return .empty }
            let named = color.name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let text = named.isEmpty ? color.families.map(\.rawValue).joined(separator: ", ") : named
            // Shades of one family stay together, in the palette's own order.
            let palette = color.families.first.flatMap(ProductColorFamily.allCases.firstIndex)
            return text.isEmpty ? .empty : .value(numeric: palette.map(Double.init), text: text)
        case .finish:
            let trimmed = row.finish?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return trimmed.isEmpty ? .empty : .value(numeric: nil, text: trimmed)
        case .size:
            let trimmed = row.size?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let numeric = row.sizeSortValue.flatMap { $0.isFinite ? $0 : nil }
            return (trimmed.isEmpty && numeric == nil)
                ? .empty : .value(numeric: numeric, text: trimmed)
        case .lastPrice:
            guard let price = row.lastPrice, price.isFinite else { return .empty }
            return .value(numeric: price, text: String(price))
        case .spec(let specKey):
            guard let cell = row.specs[specKey],
                let trimmed = cell.text?.trimmingCharacters(in: .whitespacesAndNewlines),
                !trimmed.isEmpty
            else { return .empty }
            let numeric = cell.sortValue.flatMap { $0.isFinite ? $0 : nil }
            let text = numeric == nil ? (cell.filterOption ?? trimmed) : trimmed
            return .value(numeric: numeric, text: text)
        }
    }

    /// Empty values always sort last in both ascending and descending directions.
    private static func compareRows(
        _ lhs: ProductCatalogOutTablesItemRowsItem,
        _ rhs: ProductCatalogOutTablesItemRowsItem,
        sort: CatalogSortState
    ) -> Bool {
        switch (comparable(for: lhs, key: sort.key), comparable(for: rhs, key: sort.key)) {
        case (.empty, .empty):
            return false
        case (.empty, .value):
            return false
        case (.value, .empty):
            return true
        case (.value(let leftNum, let leftText), .value(let rightNum, let rightText)):
            let ordering: ComparisonResult
            if let leftNum, let rightNum, leftNum != rightNum {
                ordering = leftNum < rightNum ? .orderedAscending : .orderedDescending
            } else if leftNum != nil, rightNum == nil {
                ordering = .orderedAscending
            } else if leftNum == nil, rightNum != nil {
                ordering = .orderedDescending
            } else {
                ordering = leftText.localizedStandardCompare(rightText)
            }
            let finalOrdering =
                ordering == .orderedSame
                ? leftText.localizedStandardCompare(rightText)
                : ordering
            switch sort.direction {
            case .asc: return finalOrdering == .orderedAscending
            case .desc: return finalOrdering == .orderedDescending
            }
        }
    }
}
