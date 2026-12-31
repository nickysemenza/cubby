import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// One heading and geometry of a related-record table.
struct RelatedTableColumn: Identifiable, Equatable {
    let id: String
    /// The short visible heading.
    let header: String
    /// The full name VoiceOver reads for the heading and before each value.
    let label: String
    let width: EntityTableColumnWidth
    /// Figures end at the trailing edge, under their heading, so digits line up.
    var isNumeric = false
    /// Stays at the trailing edge while the table scrolls sideways, for the figure the rows are read
    /// for. Only the last column can.
    var isPinned = false

    init(
        id: String, header: String, label: String? = nil, width: EntityTableColumnWidth,
        isNumeric: Bool = false, isPinned: Bool = false
    ) {
        self.id = id
        self.header = header
        self.label = label ?? header
        self.width = width
        self.isNumeric = isNumeric
        self.isPinned = isPinned
    }

    init(_ field: FieldDescriptor) {
        // A date, figure or yes/no is short, so one without a declared width asks for less than the
        // text columns do. That is the difference between fitting and scrolling on iPad.
        let isShort = [.date, .timestamp, .number, .boolean].contains(field.kind)
        self.init(
            id: field.key, header: field.columnHeader, label: field.label,
            width: EntityTableColumnWidth(bucket: field.width ?? (isShort ? "sm" : nil)),
            isNumeric: field.isMoney || (field.kind == .number && field.valueOptions == nil))
    }
}

/// Column widths for the room a table has: every column between its declared bounds, or at its
/// minimum when even those do not fit and the table scrolls sideways.
struct RelatedTableGeometry: Equatable {
    static let spacing = CubbyTokens.Space.md
    /// Narrower than this, a pinned name and one column leave nothing to scroll, so rows read better.
    static let minimumWidth: CGFloat = 360
    /// A receipt pins its cost as well as its item, so it needs room for a quantity and a whole
    /// category between them at their narrowest.
    static let receiptMinimumWidth: CGFloat = 500

    let widths: [CGFloat]
    let total: CGFloat
    let scrolls: Bool

    init(columns: [EntityTableColumnWidth], available: CGFloat, scale: CGFloat = 1) {
        let gaps = Self.spacing * CGFloat(max(0, columns.count - 1))
        let room = max(0, available - gaps)
        var widths = columns.map { $0.min * scale }
        var spare = room - widths.reduce(0, +)
        scrolls = spare < 0
        if spare > 0 {
            // The name reaches its ideal first, since it is the longest value and wraps soonest. Then
            // every column grows to its ideal, then its maximum, sharing the room in proportion.
            if let name = columns.first {
                let grown = min(spare, max(0, (name.ideal - name.min) * scale))
                widths[0] += grown
                spare -= grown
            }
            for limit in [columns.map { $0.ideal * scale }, columns.map { $0.max * scale }] {
                let headroom = zip(limit, widths).map { max(0, $0 - $1) }
                let wanted = headroom.reduce(0, +)
                guard wanted > 0, spare > 0 else { continue }
                let share = min(1, spare / wanted)
                for index in widths.indices { widths[index] += headroom[index] * share }
                spare -= wanted * share
            }
            // Past every maximum the name takes the rest, keeping the figures at the trailing edge.
            if spare > 0, !widths.isEmpty { widths[0] += spare }
        }
        self.widths = widths
        total = scrolls ? widths.reduce(0, +) + gaps : available
    }
}

/// Related records with their agreed columns under headings, for iPad and Mac. Values wrap; when the
/// columns need more room than the section has, the table scrolls sideways with the name pinned
/// (and a receipt's cost), so no column is ever left out.
struct RelatedRecordTable<Row: Identifiable, Name: View, Cell: View, Below: View>: View {
    let nameHeader: String
    let nameWidth: EntityTableColumnWidth
    let columns: [RelatedTableColumn]
    let rows: [Row]
    let available: CGFloat
    /// Opens the row's record from anywhere in the row that is not itself a control.
    let route: (Row) -> Route
    @ViewBuilder let name: (Row) -> Name
    @ViewBuilder let cell: (Row, RelatedTableColumn) -> Cell
    /// Drawn across the visible width under a row, such as the path that relates it.
    @ViewBuilder let below: (Row) -> Below
    @ScaledMetric(relativeTo: .subheadline) private var scale: CGFloat = 1
    /// Whether columns are still out of sight past the trailing edge.
    @State private var hasMoreColumns = false

    var body: some View {
        let geometry = RelatedTableGeometry(
            columns: [nameWidth] + columns.map(\.width), available: available, scale: scale)
        if geometry.scrolls {
            ScrollView(.horizontal) {
                VStack(alignment: .leading, spacing: 0) { content(geometry) }
                    .frame(width: geometry.total, alignment: .leading)
            }
            .scrollIndicatorsFlash(onAppear: true)
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            .onScrollGeometryChange(for: Bool.self) {
                $0.contentOffset.x + $0.containerSize.width < $0.contentSize.width - 1
            } action: { _, hasMore in
                hasMoreColumns = hasMore
            }
            .overlay(alignment: .topTrailing) {
                if hasMoreColumns { moreColumnsHint(geometry) }
            }
            .accessibilityIdentifier("recordPage.table.scroll")
        } else {
            LazyVStack(alignment: .leading, spacing: 0) { content(geometry) }
        }
    }

    /// Says there is more to scroll to even when a column happens to end exactly at the edge. The
    /// columns are all in the accessibility tree already, so this is only for the eye.
    private func moreColumnsHint(_ geometry: RelatedTableGeometry) -> some View {
        let pinned = columns.last?.isPinned == true ? geometry.widths[columns.count] : nil
        return LinearGradient(
            colors: [CubbyTokens.surface.opacity(0), CubbyTokens.surface], startPoint: .leading,
            endPoint: .trailing
        )
        .frame(width: CubbyTokens.Space.xl)
        .overlay(alignment: .topTrailing) {
            Image(.chevronRight)
                .font(.caption.weight(.semibold))
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
        .padding(.trailing, pinned.map { $0 + RelatedTableGeometry.spacing / 2 } ?? 0)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private func content(_ geometry: RelatedTableGeometry) -> some View {
        line(geometry, alignment: .bottom) {
            header(nameHeader, spoken: nameHeader, isNumeric: false)
        } cell: { column in
            header(column.header, spoken: column.label, isNumeric: column.isNumeric)
        }
        .padding(.bottom, CubbyTokens.Space.xs)
        ForEach(rows) { row in
            VStack(alignment: .leading, spacing: 0) {
                Separator()
                line(geometry, alignment: .center) {
                    name(row)
                } cell: { column in
                    cell(row, column)
                        .accessibilityLabel { value in
                            Text("\(column.label):")
                            value
                        }
                }
                .font(.subheadline)
                .padding(.vertical, CubbyTokens.Space.xs)
                .background {
                    // The name is the row's one spoken link; this only widens its target.
                    NavigationLink(value: route(row)) { Color.clear.contentShape(Rectangle()) }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .accessibilityHidden(true)
                }
                below(row)
                    .frame(width: available, alignment: .leading)
                    .pinnedToLeadingEdge(geometry.scrolls)
            }
            .accessibilityElement(children: .contain)
        }
    }

    private func line<Leading: View, Trailing: View>(
        _ geometry: RelatedTableGeometry, alignment: VerticalAlignment,
        @ViewBuilder name: () -> Leading, @ViewBuilder cell: @escaping (RelatedTableColumn) -> Trailing
    ) -> some View {
        HStack(alignment: alignment, spacing: RelatedTableGeometry.spacing) {
            name()
                .frame(width: geometry.widths[0], alignment: .leading)
                .frame(maxHeight: .infinity, alignment: Alignment(horizontal: .leading, vertical: alignment))
                .background { if geometry.scrolls { pinnedBackdrop(divider: .trailing) } }
                .pinnedToLeadingEdge(geometry.scrolls)
                .zIndex(1)
            ForEach(Array(columns.enumerated()), id: \.element.id) { index, column in
                let isPinned = geometry.scrolls && column.isPinned
                cell(column)
                    .multilineTextAlignment(column.isNumeric ? .trailing : .leading)
                    .frame(
                        width: geometry.widths[index + 1],
                        alignment: column.isNumeric ? .trailing : .leading
                    )
                    .frame(
                        maxHeight: isPinned ? .infinity : nil,
                        alignment: Alignment(horizontal: .trailing, vertical: alignment)
                    )
                    .background { if isPinned { pinnedBackdrop(divider: .leading) } }
                    .pinnedToTrailingEdge(isPinned, of: available)
                    .zIndex(isPinned ? 1 : 0)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    /// Opaque, and reaching into the gap beside it, so values pass out of sight behind a pinned cell.
    private func pinnedBackdrop(divider edge: HorizontalEdge) -> some View {
        CubbyTokens.surface
            .overlay(alignment: edge == .leading ? .leading : .trailing) {
                CubbyTokens.hairlineStrong.frame(width: CubbyTokens.hairlineWidth)
            }
            .padding(edge == .leading ? .leading : .trailing, -RelatedTableGeometry.spacing / 2)
    }

    private func header(_ text: String, spoken: String, isNumeric: Bool) -> some View {
        Text(text)
            .font(.caption.weight(.medium))
            .foregroundStyle(CubbyTokens.graphiteSecondary)
            .frame(maxWidth: .infinity, alignment: isNumeric ? .trailing : .leading)
            .accessibilityLabel(spoken)
            .accessibilityAddTraits(.isHeader)
    }
}

extension View {
    /// Holds this view at the leading edge of the horizontal scroll view around it.
    fileprivate func pinnedToLeadingEdge(_ isPinned: Bool) -> some View {
        visualEffect { content, proxy in
            content.offset(
                x: isPinned ? max(0, -proxy.frame(in: .scrollView(axis: .horizontal)).minX) : 0)
        }
    }

    /// Holds this view at the trailing edge of the horizontal scroll view around it, `width` wide.
    fileprivate func pinnedToTrailingEdge(_ isPinned: Bool, of width: CGFloat) -> some View {
        visualEffect { content, proxy in
            content.offset(
                x: isPinned
                    ? min(0, width - proxy.frame(in: .scrollView(axis: .horizontal)).maxX) : 0)
        }
    }
}

/// Measures the room a section gives its related records and says whether a table fits there:
/// iPad and Mac at ordinary text sizes. iPhone, a compact split and accessibility sizes keep rows.
struct RelatedRecordsLayout<Content: View>: View {
    var minimumWidth = RelatedTableGeometry.minimumWidth
    /// The width a table may use, or nil for rows.
    @ViewBuilder let content: (CGFloat?) -> Content
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @State private var width: CGFloat?

    private var allowsTable: Bool {
        guard !dynamicTypeSize.isAccessibilitySize else { return false }
        #if os(macOS)
            return true
        #else
            return horizontalSizeClass == .regular && UIDevice.current.userInterfaceIdiom != .phone
        #endif
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !allowsTable {
                content(nil)
            } else if let width {
                content(width >= minimumWidth ? width : nil)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) {
            $0.size.width.rounded(.down)
        } action: {
            width = $0
        }
    }
}
