import CubbyAPI
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

package enum CatalogPhotoSize: String, CaseIterable, Hashable {
    case small
    case large

    package var label: String {
        switch self {
        case .small: "Small"
        case .large: "Large"
        }
    }

    package var compactThumbSize: CGFloat {
        switch self {
        case .small: 44
        case .large: 64
        }
    }

    package var tableThumbSize: CGFloat {
        switch self {
        case .small: 36
        case .large: 56
        }
    }
}

/// Renders one category's McMaster-style catalog tables (`product.catalog`).
///
/// - Compact width (iPhone): **Stacked Spec List** — vertical `SheetCard` rows with 2–3 inline
///   spec pills (promoting active filtered/sorted specs), sibling group cards with a 3 pt left
///   rail, trailing tabular last paid price, and 1-tap inline expansion for all spec columns.
/// - Regular width (iPad) and macOS: full horizontally scrolling multi-column table with sortable
///   column headers, filter chips, and group heading bands.
package struct CatalogTablesView: View {
    package let tables: [ProductCatalogOutTablesItem]
    package let onOpenProduct: (ProductCode) -> Void
    package let initialExpandedRowIDs: Set<String>
    package let initialFilters: [String: CatalogFilterState]
    package let initialSort: [String: CatalogSortState]
    package let initiallyGroupedByColor: Bool
    package let forceLayout: LayoutMode?
    /// Overview cap on total rows drawn across tables; nil draws every row.
    package let rowLimit: Int?
    package let onOpenAll: (() -> Void)?

    package enum LayoutMode: Sendable {
        case stacked
        case table
    }

    @AppStorage("cubby.catalog.photoSize") private var storedPhotoSize = CatalogPhotoSize.small.rawValue
    #if os(iOS)
        @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    #endif

    package init(
        tables: [ProductCatalogOutTablesItem],
        initialExpandedRowIDs: Set<String> = [],
        initialFilters: [String: CatalogFilterState] = [:],
        initialSort: [String: CatalogSortState] = [:],
        initiallyGroupedByColor: Bool = false,
        forceLayout: LayoutMode? = nil,
        rowLimit: Int? = nil,
        onOpenAll: (() -> Void)? = nil,
        onOpenProduct: @escaping (ProductCode) -> Void
    ) {
        self.tables = tables
        self.initialExpandedRowIDs = initialExpandedRowIDs
        self.initialFilters = initialFilters
        self.initialSort = initialSort
        self.initiallyGroupedByColor = initiallyGroupedByColor
        self.forceLayout = forceLayout
        self.rowLimit = rowLimit
        self.onOpenAll = onOpenAll
        self.onOpenProduct = onOpenProduct
    }

    private var photoSizeBinding: Binding<CatalogPhotoSize> {
        Binding(
            get: { CatalogPhotoSize(rawValue: storedPhotoSize) ?? .small },
            set: { storedPhotoSize = $0.rawValue }
        )
    }

    private var usesStackedLayout: Bool {
        if let forceLayout { return forceLayout == .stacked }
        #if os(iOS)
            return horizontalSizeClass == .compact
        #else
            return false
        #endif
    }

    /// Distributes the overview's rows across tables in order; nil leaves every table uncapped.
    private var tableCaps: [Int?] {
        guard let held else { return Array(repeating: nil, count: tables.count) }
        var remaining = held.shown
        return tables.map { table in
            let take = min(table.rows.count, max(remaining, 0))
            remaining -= take
            return take
        }
    }

    /// The rows an overview holds back across every table, or nil when it draws them all.
    private var held: HeldRows? {
        HeldRows(limit: rowLimit, total: tables.reduce(0) { $0 + $1.rows.count })
    }

    package var body: some View {
        let caps = tableCaps
        let firstVisible = caps.firstIndex { $0 != 0 }
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
            ForEach(Array(tables.enumerated()), id: \.element.id) { index, table in
                if let cap = caps[index], cap == 0 {
                    EmptyView()
                } else {
                    CatalogTableSectionView(
                        table: table,
                        hideHeading: CatalogTableModel.shouldHideHeading(tables: tables, table: table),
                        showsPhotoSizeToggle: index == firstVisible,
                        photoSize: photoSizeBinding,
                        usesStackedLayout: usesStackedLayout,
                        rowLimit: caps[index],
                        initialExpandedRowIDs: initialExpandedRowIDs,
                        initialFilter: initialFilters[table.id] ?? CatalogFilterState(),
                        initialSort: initialSort[table.id],
                        initiallyGroupedByColor: initiallyGroupedByColor,
                        onOpenProduct: onOpenProduct
                    )
                }
            }
            if let held {
                HeldRowsFooter(
                    held: held, noun: "products", identifier: "catalog.showAll", onShowAll: onOpenAll)
            }
        }
        .accessibilityIdentifier("catalog.tables")
    }
}

private struct CatalogTableSectionView: View {
    let table: ProductCatalogOutTablesItem
    let hideHeading: Bool
    let showsPhotoSizeToggle: Bool
    @Binding var photoSize: CatalogPhotoSize
    let usesStackedLayout: Bool
    let rowLimit: Int?
    let onOpenProduct: (ProductCode) -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .subheadline) private var columnScale: CGFloat = 1

    @State private var filters: CatalogFilterState
    @State private var sort: CatalogSortState?
    @State private var groupsByColor: Bool
    @State private var expandedRowIDs: Set<String>

    init(
        table: ProductCatalogOutTablesItem,
        hideHeading: Bool,
        showsPhotoSizeToggle: Bool,
        photoSize: Binding<CatalogPhotoSize>,
        usesStackedLayout: Bool,
        rowLimit: Int? = nil,
        initialExpandedRowIDs: Set<String>,
        initialFilter: CatalogFilterState,
        initialSort: CatalogSortState?,
        initiallyGroupedByColor: Bool,
        onOpenProduct: @escaping (ProductCode) -> Void
    ) {
        self.table = table
        self.hideHeading = hideHeading
        self.showsPhotoSizeToggle = showsPhotoSizeToggle
        self._photoSize = photoSize
        self.usesStackedLayout = usesStackedLayout
        self.rowLimit = rowLimit
        self.onOpenProduct = onOpenProduct
        _filters = State(initialValue: initialFilter)  // state-init-ok: section initial filter
        _sort = State(initialValue: initialSort)  // state-init-ok: section initial sort
        _groupsByColor = State(initialValue: initiallyGroupedByColor)  // state-init-ok: initial grouping
        _expandedRowIDs = State(initialValue: initialExpandedRowIDs)  // state-init-ok: initial expand
    }

    private func countLabel(for processed: CatalogProcessedTable) -> String {
        let total = processed.totalRowCount
        let noun = total == 1 ? "item" : "items"
        if !filters.isEmpty {
            return "\(processed.matchingRowCount) of \(total) \(noun)"
        }
        return "\(total) \(noun)"
    }

    private func cappedEntries(_ entries: [CatalogDisplayEntry]) -> [CatalogDisplayEntry] {
        guard let rowLimit, filters.isEmpty else { return entries }
        var kept: [CatalogDisplayEntry] = []
        var rowsSeen = 0
        for entry in entries {
            guard rowsSeen < rowLimit else { break }
            switch entry {
            case .group:
                kept.append(entry)
            case .row:
                kept.append(entry)
                rowsSeen += 1
            }
        }
        return kept
    }

    var body: some View {
        let processed = CatalogTableModel.filterAndSort(
            table: table, filters: filters, sort: sort,
            groupByColor: groupsByColor && CatalogTableModel.canGroupByColor(table))
        let shownEntries = cappedEntries(processed.entries)
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            sectionHeader(processed: processed)

            if !table.filterColumns.isEmpty || hasColorChips || hasSizeChips {
                filterBar(processed: processed)
            }

            if processed.totalRowCount == 0 {
                SheetCard {
                    Text("No products in this table.")
                        .font(.subheadline)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            } else if processed.matchingRowCount == 0 {
                SheetCard {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                        Text("No matching products")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(CubbyTokens.foreground)
                        Button("Clear filters") {
                            filters.clear()
                        }
                        .buttonStyle(.bordered)
                    }
                }
            } else if usesStackedLayout {
                stackedSpecList(shownEntries)
            } else {
                multiColumnTable(shownEntries)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("catalog.table.\(table.id)")
    }

    @ViewBuilder
    private func sectionHeader(processed: CatalogProcessedTable) -> some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                sectionTitleAndCount(processed: processed)
                HStack(spacing: CubbyTokens.Space.sm) {
                    sortMenu
                    if showsPhotoSizeToggle {
                        ChoiceStrip(
                            "Photo size",
                            selection: $photoSize,
                            options: CatalogPhotoSize.allCases.map { ($0, $0.label) }
                        )
                        .fixedSize()
                    }
                    Spacer(minLength: 0)
                }
            }
        } else {
            HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
                sectionTitleAndCount(processed: processed)
                Spacer(minLength: CubbyTokens.Space.xs)
                sortMenu
                if showsPhotoSizeToggle {
                    ChoiceStrip(
                        "Photo size",
                        selection: $photoSize,
                        options: CatalogPhotoSize.allCases.map { ($0, $0.label) }
                    )
                    .fixedSize()
                }
            }
        }
    }

    @ViewBuilder
    private func sectionTitleAndCount(processed: CatalogProcessedTable) -> some View {
        let label = countLabel(for: processed)
        if !hideHeading {
            if usesStackedLayout {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(table.title)
                        .font(.headline)
                        .foregroundStyle(CubbyTokens.foreground)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)
                    Text(label)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                }
            } else {
                Text(table.title)
                    .font(.headline)
                    .foregroundStyle(CubbyTokens.foreground)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                    .accessibilityAddTraits(.isHeader)
                Text(label)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
            }
        } else if !filters.isEmpty {
            Text(label)
                .font(.caption.monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }

    private var sortMenu: some View {
        Menu {
            sortOption("Default order", key: nil)
            Divider()
            sortOption("Name", key: .name)
            sortOption("Brand", key: .brand)
            if table.showColorColumn {
                sortOption("Color", key: .color)
            }
            if table.showFinishColumn {
                sortOption("Finish", key: .finish)
            }
            if table.showSizeColumn {
                sortOption("Size", key: .size)
            }
            sortOption("Last price", key: .lastPrice)
            if !table.specColumns.isEmpty {
                Divider()
                ForEach(table.specColumns, id: \.key) { col in
                    sortOption(col.label, key: .spec(col.key))
                }
            }
        } label: {
            HStack(spacing: CubbyTokens.Space.xs) {
                Image(.sort)
                    .font(.subheadline)
                if let sort {
                    Image(sort.direction == .asc ? .chevronUp : .chevronDown)
                        .font(.caption2.weight(.semibold))
                }
            }
            .foregroundStyle(sort == nil ? CubbyTokens.graphiteSecondary : CubbyTokens.interaction)
            .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
            .contentShape(Rectangle())
        }
        .menuIndicator(.hidden)
        #if os(macOS)
            .menuStyle(.borderlessButton)
            .fixedSize()
        #endif
        .accessibilityLabel(sortMenuAccessibilityLabel)
        .accessibilityIdentifier("catalog.sort.\(table.id)")
    }

    private var sortMenuAccessibilityLabel: String {
        guard let sort else { return "Sort \(table.title)" }
        let dir = sort.direction == .asc ? "ascending" : "descending"
        return "Sorted \(sortLabel(for: sort.key)) \(dir)"
    }

    private func sortLabel(for key: CatalogSortKey) -> String {
        switch key {
        case .name: "Name"
        case .brand: "Brand"
        case .color: "Color"
        case .finish: "Finish"
        case .size: "Size"
        case .lastPrice: "Last price"
        case .spec(let specKey):
            table.specColumns.first(where: { $0.key == specKey })?.label ?? specKey
        }
    }

    @ViewBuilder
    private func sortOption(_ label: String, key: CatalogSortKey?) -> some View {
        Button {
            if let key {
                sort = CatalogSortState.toggled(sort, column: key)
            } else {
                sort = nil
            }
        } label: {
            if let key, sort?.key == key {
                Label(
                    "\(label) (\(sort?.direction == .asc ? "↑" : "↓"))",
                    icon: .check
                )
            } else if key == nil && sort == nil {
                Label(label, icon: .check)
            } else {
                Text(label)
            }
        }
    }

    // MARK: - Filter Chips

    @ViewBuilder
    private func filterBar(processed: CatalogProcessedTable) -> some View {
        if usesStackedLayout {
            ScrollView(.horizontal) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    filterChipButton(
                        label: "All (\(processed.totalRowCount))",
                        selected: filters.isEmpty,
                        accessibilityLabel: "All items, \(processed.totalRowCount)"
                    ) {
                        filters.clear()
                    }
                    if hasColorChips {
                        stackedFilterLabel("Color")
                        colorFilterChips
                    }
                    if hasSizeChips {
                        stackedFilterLabel("Size")
                        sizeFilterChips
                    }
                    ForEach(table.filterColumns, id: \.key) { column in
                        stackedFilterLabel(column.label)
                        ForEach(column.options, id: \.self) { option in
                            let isOn = filters.isSelected(option, in: column.key)
                            filterChipButton(
                                label: option,
                                selected: isOn,
                                accessibilityLabel: "\(column.label): \(option)"
                            ) {
                                filters.toggle(columnKey: column.key, value: option)
                            }
                        }
                    }
                }
                .padding(.vertical, CubbyTokens.Space.xs)
            }
            .scrollIndicators(.hidden)
        } else {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                if hasColorChips {
                    filterRow("Color") { colorFilterChips }
                }
                if hasSizeChips {
                    filterRow("Size") { sizeFilterChips }
                }
                ForEach(table.filterColumns, id: \.key) { column in
                    filterRow(column.label) {
                        ForEach(column.options, id: \.self) { option in
                            let isOn = filters.isSelected(option, in: column.key)
                            filterChipButton(
                                label: option,
                                selected: isOn,
                                accessibilityLabel: "\(column.label): \(option)"
                            ) {
                                filters.toggle(columnKey: column.key, value: option)
                            }
                        }
                    }
                }
                if !filters.isEmpty {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        Text("\(processed.matchingRowCount) of \(processed.totalRowCount) matching")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                        Button {
                            filters.clear()
                        } label: {
                            Label("Clear filters", icon: .clear)
                                .font(.caption.weight(.medium))
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(CubbyTokens.interaction)
                    }
                }
            }
        }
    }

    private func stackedFilterLabel(_ label: String) -> some View {
        Text(label)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(CubbyTokens.graphiteSecondary)
            .padding(.leading, CubbyTokens.Space.xs)
            .accessibilityHidden(true)
    }

    private func filterRow(
        _ label: String, @ViewBuilder chips: () -> some View
    ) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            Text(label)
                .font(.caption.weight(.medium))
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .frame(minWidth: 72, alignment: .leading)
            WrappingFactsLayout(spacing: CubbyTokens.Space.xs) { chips() }
        }
    }

    private var hasColorChips: Bool {
        table.showColorColumn
            && (!table.colorFilter.isEmpty || CatalogTableModel.canGroupByColor(table))
    }

    private var hasSizeChips: Bool {
        !table.sizeFilter.isEmpty
    }

    @ViewBuilder
    private var sizeFilterChips: some View {
        ForEach(table.sizeFilter, id: \.self) { size in
            filterChipButton(
                label: size,
                selected: filters.sizes.contains(size),
                accessibilityLabel: "Size: \(size)"
            ) {
                filters.toggle(size: size)
            }
        }
    }

    @ViewBuilder
    private var colorFilterChips: some View {
        ForEach(table.colorFilter, id: \.family) { choice in
            filterChipButton(
                label: choice.family.rawValue,
                swatch: choice.hex,
                selected: filters.colorFamilies.contains(choice.family),
                accessibilityLabel: "Color: \(choice.family.rawValue)"
            ) {
                filters.toggle(colorFamily: choice.family)
            }
        }
        if CatalogTableModel.canGroupByColor(table) {
            filterChipButton(
                label: "Group by color", selected: groupsByColor, accessibilityLabel: "Group by color"
            ) {
                groupsByColor.toggle()
            }
            .accessibilityIdentifier("catalog.groupByColor.\(table.id)")
        }
    }

    private func filterChipButton(
        label: String,
        swatch: ProductSwatchHex? = nil,
        selected: Bool,
        accessibilityLabel: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: CubbyTokens.Space.xs) {
                if let swatch { ColorSwatch(hexes: [swatch], size: .small) }
                Text(label)
            }
            .font(.caption.weight(selected ? .semibold : .medium))
            .foregroundStyle(selected ? CubbyTokens.onAccent : CubbyTokens.foreground)
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.vertical, CubbyTokens.Space.sm)
            .background(
                Capsule().fill(selected ? CubbyTokens.cta : CubbyTokens.surface)
            )
            .overlay(
                Capsule().strokeBorder(
                    selected ? Color.clear : CubbyTokens.hairline,
                    lineWidth: CubbyTokens.hairlineWidth
                )
            )
            .frame(minHeight: CubbyTokens.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    // MARK: - Compact Stacked Spec List (Option 2)

    private enum StackedChunk: Identifiable {
        case group(id: String, title: String, rowCount: Int, rows: [ProductCatalogOutTablesItemRowsItem])
        case standalone(id: String, rows: [ProductCatalogOutTablesItemRowsItem])

        var id: String {
            switch self {
            case .group(let id, _, _, _): "chunk-group-\(id)"
            case .standalone(let id, _): "chunk-standalone-\(id)"
            }
        }
    }

    private func chunkEntries(_ entries: [CatalogDisplayEntry]) -> [StackedChunk] {
        var chunks: [StackedChunk] = []
        var currentGroup:
            (id: String, title: String, count: Int, rows: [ProductCatalogOutTablesItemRowsItem])?
        var currentStandalone: [ProductCatalogOutTablesItemRowsItem] = []

        func flushStandalone() {
            guard !currentStandalone.isEmpty else { return }
            let id = currentStandalone[0].id.rawValue
            chunks.append(.standalone(id: id, rows: currentStandalone))
            currentStandalone = []
        }

        func flushGroup() {
            guard let group = currentGroup else { return }
            chunks.append(.group(id: group.id, title: group.title, rowCount: group.count, rows: group.rows))
            currentGroup = nil
        }

        for entry in entries {
            switch entry {
            case .group(let id, let title, let rowCount):
                flushStandalone()
                flushGroup()
                currentGroup = (id: id, title: title, count: rowCount, rows: [])
            case .row(let row, let inGroup, _, _):
                if inGroup, currentGroup != nil {
                    currentGroup?.rows.append(row)
                } else {
                    flushGroup()
                    currentStandalone.append(row)
                }
            }
        }
        flushGroup()
        flushStandalone()
        return chunks
    }

    private func stackedSpecList(_ entries: [CatalogDisplayEntry]) -> some View {
        let chunks = chunkEntries(entries)
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            ForEach(chunks) { chunk in
                switch chunk {
                case .group(_, let title, let rowCount, let rows):
                    SheetCard(padding: 0, spacing: 0) {
                        HStack(spacing: CubbyTokens.Space.sm) {
                            Text(title)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(CubbyTokens.foreground)
                                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                            Spacer(minLength: CubbyTokens.Space.xs)
                            Text(rowCount == 1 ? "1 item" : "\(rowCount) items")
                                .font(.caption2.weight(.medium).monospacedDigit())
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                                .padding(.horizontal, CubbyTokens.Space.sm)
                                .padding(.vertical, CubbyTokens.Space.xs)
                                .background(
                                    Capsule().fill(CubbyTokens.surface)
                                )
                        }
                        .padding(.horizontal, CubbyTokens.Space.md)
                        .padding(.vertical, CubbyTokens.Space.sm)
                        .background(CubbyTokens.well)

                        Separator()

                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(rows.enumerated()), id: \.element.id) { idx, row in
                                if idx > 0 { Separator(inset: CubbyTokens.Space.md) }
                                stackedRow(row, inGroup: true)
                            }
                        }
                    }
                case .standalone(_, let rows):
                    SheetCard(padding: 0, spacing: 0) {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(rows.enumerated()), id: \.element.id) { idx, row in
                                if idx > 0 { Separator(inset: CubbyTokens.Space.md) }
                                stackedRow(row, inGroup: false)
                            }
                        }
                    }
                }
            }
        }
    }

    private func stackedRow(_ row: ProductCatalogOutTablesItemRowsItem, inGroup: Bool) -> some View {
        let isExpanded = expandedRowIDs.contains(row.id.rawValue)
        let promoted = CatalogTableModel.promotedSpecColumns(
            for: table, row: row, filters: filters, sort: sort, limit: 3)
        let hasExpandableDetails =
            !table.specColumns.isEmpty || table.showSizeColumn || row.color != nil || row.finish != nil
            || row.lastPrice != nil || row.unitPrice != nil
            || (row.onHandUnitsLabel.valueIfPresent ?? nil) != nil

        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
                // Primary row button opens the Product; chevron disclosure sits outside this button.
                Button {
                    onOpenProduct(row.id)
                } label: {
                    HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
                        MediaCover(
                            url: row.photoUrl.flatMap(URL.init(string:)),
                            size: photoSize.compactThumbSize,
                            symbol: .product,
                            contentMode: .fit
                        )

                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                            if dynamicTypeSize.isAccessibilitySize {
                                Text(row.name)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(CubbyTokens.foreground)
                                    .multilineTextAlignment(.leading)
                                    .fixedSize(horizontal: false, vertical: true)
                                if let price = row.lastPrice {
                                    Text(ValueFormat.currency(price))
                                        .font(.subheadline.weight(.semibold).monospacedDigit())
                                        .foregroundStyle(CubbyTokens.foreground)
                                } else if let unitPrice = row.unitPrice {
                                    Text(unitPrice.label)
                                        .font(.subheadline.weight(.semibold).monospacedDigit())
                                        .foregroundStyle(CubbyTokens.foreground)
                                }
                            } else {
                                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                                    Text(row.name)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(CubbyTokens.foreground)
                                        .lineLimit(2)
                                        .multilineTextAlignment(.leading)
                                    Spacer(minLength: CubbyTokens.Space.xs)
                                    if let price = row.lastPrice {
                                        Text(ValueFormat.currency(price))
                                            .font(.subheadline.weight(.semibold).monospacedDigit())
                                            .foregroundStyle(CubbyTokens.foreground)
                                            .lineLimit(1)
                                    } else if let unitPrice = row.unitPrice {
                                        Text(unitPrice.label)
                                            .font(.subheadline.weight(.semibold).monospacedDigit())
                                            .foregroundStyle(CubbyTokens.foreground)
                                            .lineLimit(1)
                                    }
                                }
                            }

                            if let brand = row.brand?.trimmingCharacters(in: .whitespacesAndNewlines),
                                !brand.isEmpty
                            {
                                Text(brand)
                                    .font(.caption)
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                            }

                            inlineSpecPills(for: row, promoted: promoted)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(.vertical, CubbyTokens.Space.sm + 2)
                    .padding(.leading, CubbyTokens.Space.md)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("catalog.row.\(row.id.rawValue)")

                if hasExpandableDetails {
                    Button {
                        if isExpanded {
                            expandedRowIDs.remove(row.id.rawValue)
                        } else {
                            expandedRowIDs.insert(row.id.rawValue)
                        }
                    } label: {
                        Image(isExpanded ? .chevronUp : .chevronDown)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(
                                isExpanded ? CubbyTokens.interaction : CubbyTokens.graphiteSecondary
                            )
                            .frame(width: CubbyTokens.touchTarget, height: CubbyTokens.touchTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(
                        isExpanded ? "Hide specs for \(row.name)" : "Show all specs for \(row.name)"
                    )
                    .accessibilityIdentifier("catalog.row.expand.\(row.id.rawValue)")
                } else {
                    Spacer().frame(width: CubbyTokens.Space.md)
                }
            }

            if isExpanded {
                expandedSpecGrid(for: row)
            }
        }
        .overlay(alignment: .leading) {
            if inGroup {
                Rectangle()
                    .fill(CubbyTokens.hairlineStrong)
                    .frame(width: 3)
            }
        }
    }

    @ViewBuilder
    private func inlineSpecPills(
        for row: ProductCatalogOutTablesItemRowsItem,
        promoted: [ProductCatalogOutTablesItemSpecColumnsItem]
    ) -> some View {
        let sizePill: String? =
            table.showSizeColumn ? row.size?.trimmingCharacters(in: .whitespacesAndNewlines) : nil
        let hasSize = !(sizePill?.isEmpty ?? true)
        let color = table.showColorColumn ? row.color : nil
        let finish = table.showFinishColumn ? finishText(row) : nil
        if hasSize || color?.displayName != nil || finish != nil || !promoted.isEmpty {
            WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                if let color, let name = color.displayName {
                    specPill(
                        text: name, color: color,
                        emphasized: !filters.colorFamilies.isEmpty || sort?.key == .color)
                }
                if let finish {
                    specPill(text: finish, emphasized: sort?.key == .finish)
                }
                if let sizePill, !sizePill.isEmpty {
                    specPill(text: sizePill, emphasized: true)
                }
                ForEach(Array(promoted.enumerated()), id: \.element.key) { index, column in
                    if let text = row.specs[column.key]?.text?.trimmingCharacters(
                        in: .whitespacesAndNewlines),
                        !text.isEmpty
                    {
                        let emphasized =
                            (!hasSize && index == 0)
                            || filters.selections[column.key]?.isEmpty == false
                            || sort?.key == .spec(column.key)
                        specPill(text: text, emphasized: emphasized)
                    }
                }
            }
            .padding(.top, CubbyTokens.Space.xs)
        }
    }

    private func finishText(_ row: ProductCatalogOutTablesItemRowsItem) -> String? {
        let finish = row.finish?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return finish.isEmpty ? nil : finish
    }

    private func specPill(
        text: String, color: ProductColorFact? = nil, emphasized: Bool
    ) -> some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            if let color { ColorSwatch(color, size: .small) }
            Text(text)
        }
        .font(.caption2.weight(.medium))
        .foregroundStyle(emphasized ? CubbyTokens.interaction : CubbyTokens.foregroundSecondary)
        .padding(.horizontal, CubbyTokens.Space.sm)
        .padding(.vertical, CubbyTokens.Space.xs)
        .background(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                .fill(emphasized ? CubbyTokens.positiveSurface : CubbyTokens.well)
        )
        .lineLimit(1)
    }

    private func expandedSpecGrid(for row: ProductCatalogOutTablesItemRowsItem) -> some View {
        let cells = detailSpecCells(for: row)
        let columnCount: Int =
            if dynamicTypeSize >= .accessibility3 {
                1
            } else if dynamicTypeSize.isAccessibilitySize {
                2
            } else {
                3
            }
        let columns = Array(
            repeating: GridItem(.flexible(), alignment: .topLeading),
            count: columnCount
        )
        return LazyVGrid(columns: columns, alignment: .leading, spacing: CubbyTokens.Space.sm) {
            ForEach(cells) { cell in
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(cell.label)
                        .font(.caption2)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    Text(cell.value)
                        .font(.caption.weight(.semibold).monospacedDigit())
                        .foregroundStyle(CubbyTokens.foreground)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
            }
        }
        .padding(CubbyTokens.Space.md)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                .fill(CubbyTokens.well)
        )
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.bottom, CubbyTokens.Space.md)
    }

    private struct SpecDetailItem: Identifiable {
        let id: String
        let label: String
        let value: String
    }

    private func detailSpecCells(for row: ProductCatalogOutTablesItemRowsItem) -> [SpecDetailItem] {
        var items: [SpecDetailItem] = []
        if table.showColorColumn, let color = row.color?.displayName {
            items.append(SpecDetailItem(id: "color", label: "Color", value: color))
        }
        if table.showFinishColumn, let finish = finishText(row) {
            items.append(SpecDetailItem(id: "finish", label: "Finish", value: finish))
        }
        if table.showSizeColumn,
            let size = row.size?.trimmingCharacters(in: .whitespacesAndNewlines),
            !size.isEmpty
        {
            items.append(SpecDetailItem(id: "size", label: "Size", value: size))
        }
        for col in table.specColumns {
            let value = row.specs[col.key]?.text?.trimmingCharacters(in: .whitespacesAndNewlines)
            items.append(
                SpecDetailItem(
                    id: "spec:\(col.key)",
                    label: col.label,
                    value: (value?.isEmpty == false) ? value! : "—"
                ))
        }
        if let onHand = row.onHandUnitsLabel.valueIfPresent ?? nil {
            items.append(
                SpecDetailItem(
                    id: "onHand", label: "On hand", value: onHand
                ))
        }
        if let price = row.lastPrice {
            var priceText = ValueFormat.currency(price)
            if let date = row.lastPriceDate,
                let formatted = DatePresentation.absolute(of: date, compact: true)
            {
                priceText += " · \(formatted)"
            }
            items.append(SpecDetailItem(id: "lastPrice", label: "Last price", value: priceText))
        }
        if let unitPrice = row.unitPrice {
            items.append(SpecDetailItem(id: "unitPrice", label: "Unit price", value: unitPrice.label))
        }
        return items
    }

    // MARK: - Regular Width (iPad & macOS) Multi-Column Table

    private func multiColumnTable(_ entries: [CatalogDisplayEntry]) -> some View {
        let thumb = photoSize.tableThumbSize
        return SheetCard(padding: 0, spacing: 0) {
            ScrollView(.horizontal) {
                VStack(alignment: .leading, spacing: 0) {
                    tableHeaderRow(thumbWidth: thumb)
                    Separator()
                    ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
                        if index > 0 { Separator() }
                        switch entry {
                        case .group(_, let title, let rowCount):
                            HStack(spacing: CubbyTokens.Space.sm) {
                                Text(title)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(CubbyTokens.foreground)
                                Text("\(rowCount)")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                                Spacer()
                            }
                            .padding(.horizontal, CubbyTokens.Space.md)
                            .padding(.vertical, CubbyTokens.Space.sm)
                            .background(CubbyTokens.well)
                            .overlay(alignment: .leading) {
                                Rectangle().fill(CubbyTokens.hairlineStrong).frame(width: 3)
                            }
                        case .row(let row, let inGroup, _, _):
                            tableDataRow(row: row, inGroup: inGroup, thumbSize: thumb)
                        }
                    }
                }
            }
        }
    }

    private var showUnitPriceColumn: Bool {
        table.rows.contains { $0.unitPrice != nil }
    }

    private func scaledColumnWidth(_ base: CGFloat) -> CGFloat {
        base * columnScale
    }

    private func tableHeaderRow(thumbWidth: CGFloat) -> some View {
        HStack(spacing: CubbyTokens.Space.lg) {
            Color.clear.frame(width: thumbWidth, height: 1)
            sortableHeaderCell("Name", key: .name, width: scaledColumnWidth(240), alignment: .leading)
            sortableHeaderCell("Brand", key: .brand, width: scaledColumnWidth(120), alignment: .leading)
            if table.showColorColumn {
                sortableHeaderCell("Color", key: .color, width: scaledColumnWidth(152), alignment: .leading)
            }
            if table.showFinishColumn {
                sortableHeaderCell("Finish", key: .finish, width: scaledColumnWidth(96), alignment: .leading)
            }
            if table.showSizeColumn {
                sortableHeaderCell("Size", key: .size, width: scaledColumnWidth(96), alignment: .leading)
            }
            ForEach(table.specColumns, id: \.key) { col in
                sortableHeaderCell(
                    col.label,
                    key: .spec(col.key),
                    width: scaledColumnWidth(112),
                    alignment: col.align == .end ? .trailing : .leading
                )
            }
            sortableHeaderCell(
                "Last price", key: .lastPrice, width: scaledColumnWidth(96), alignment: .trailing)
            if showUnitPriceColumn {
                Text("Unit price")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                    .frame(width: scaledColumnWidth(112), alignment: .trailing)
                    .frame(minHeight: 30)
            }
        }
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.xs)
        .background(CubbyTokens.well.opacity(0.6))
    }

    private func sortableHeaderCell(
        _ label: String,
        key: CatalogSortKey,
        width: CGFloat,
        alignment: Alignment
    ) -> some View {
        let active = sort?.key == key
        return Button {
            sort = CatalogSortState.toggled(sort, column: key)
        } label: {
            HStack(spacing: CubbyTokens.Space.xs) {
                if alignment == .trailing { Spacer(minLength: 0) }
                Text(label)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(active ? CubbyTokens.interaction : CubbyTokens.graphiteSecondary)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                if active, let dir = sort?.direction {
                    Image(dir == .asc ? .chevronUp : .chevronDown)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(CubbyTokens.interaction)
                }
                if alignment == .leading { Spacer(minLength: 0) }
            }
            .frame(width: width, alignment: alignment)
            .frame(minHeight: 30)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(
            active
                ? "\(label), sorted \(sort?.direction == .asc ? "ascending" : "descending")"
                : "Sort by \(label)"
        )
    }

    @ViewBuilder
    private func colorCell(_ color: ProductColorFact?) -> some View {
        if let color, let name = color.displayName {
            ColorLabel(color)
                .font(.subheadline)
                .foregroundStyle(CubbyTokens.foreground)
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                .multilineTextAlignment(.leading)
                .accessibilityLabel("Color: \(name)")
        } else {
            Text("").accessibilityLabel("Color: not known")
        }
    }

    private func tableDataRow(
        row: ProductCatalogOutTablesItemRowsItem,
        inGroup: Bool,
        thumbSize: CGFloat
    ) -> some View {
        Button {
            onOpenProduct(row.id)
        } label: {
            HStack(spacing: CubbyTokens.Space.lg) {
                MediaCover(
                    url: row.photoUrl.flatMap(URL.init(string:)),
                    size: thumbSize,
                    symbol: .product,
                    contentMode: .fit
                )
                Text(row.name)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(CubbyTokens.interaction)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                    .multilineTextAlignment(.leading)
                    .frame(width: scaledColumnWidth(240), alignment: .leading)
                Text(row.brand?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                    .frame(width: scaledColumnWidth(120), alignment: .leading)
                if table.showColorColumn {
                    colorCell(row.color)
                        .frame(width: scaledColumnWidth(152), alignment: .leading)
                }
                if table.showFinishColumn {
                    let finish = finishText(row)
                    Text(finish ?? "")
                        .font(.subheadline)
                        .foregroundStyle(CubbyTokens.foreground)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                        .frame(width: scaledColumnWidth(96), alignment: .leading)
                        .accessibilityLabel("Finish: \(finish ?? "not known")")
                }
                if table.showSizeColumn {
                    Text(row.size?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                        .frame(width: scaledColumnWidth(96), alignment: .leading)
                }
                ForEach(table.specColumns, id: \.key) { col in
                    let text = row.specs[col.key]?.text?.trimmingCharacters(in: .whitespacesAndNewlines)
                    Text(text ?? "")
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(CubbyTokens.foreground)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                        .frame(
                            width: scaledColumnWidth(112),
                            alignment: col.align == .end ? .trailing : .leading
                        )
                        .accessibilityLabel(
                            text?.isEmpty == false ? "\(col.label): \(text!)" : "\(col.label): not known"
                        )
                }
                Text(row.lastPrice.map { ValueFormat.currency($0) } ?? "")
                    .font(.subheadline.weight(.medium).monospacedDigit())
                    .foregroundStyle(CubbyTokens.foreground)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                    .frame(width: scaledColumnWidth(96), alignment: .trailing)
                    .accessibilityLabel(
                        row.lastPrice.map { "Last price: \(ValueFormat.currency($0))" }
                            ?? "Last price: not known"
                    )
                if showUnitPriceColumn {
                    Text(row.unitPrice?.label ?? "")
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                        .frame(width: scaledColumnWidth(112), alignment: .trailing)
                        .accessibilityLabel(
                            row.unitPrice.map { "Unit price: \($0.label)" }
                                ?? "Unit price: not known"
                        )
                }
            }
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.vertical, CubbyTokens.Space.sm)
            .frame(minHeight: CubbyTokens.rowHeight)
            .background(inGroup ? CubbyTokens.well.opacity(0.35) : Color.clear)
            .overlay(alignment: .leading) {
                if inGroup {
                    Rectangle().fill(CubbyTokens.hairlineStrong).frame(width: 3)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("catalog.table.row.\(row.id.rawValue)")
    }
}
