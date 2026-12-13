import CubbyKitCore
import SwiftUI

/// One visual row for entity records and event projections. Callers own data and navigation:
/// a navigable row wraps the whole row in its one link, never a link on the title. A row
/// command sits beside that link, outside it. The row owns thumbnail fallback, identity/context,
/// the trailing rail, and wrapping geometry.
///
/// The Sunroom compact two-line + data-ink row: iPhone rows start at 44 points with a 36-point
/// thumbnail (never below the 44-point touch target); Mac rows are 34 points with a 24-point
/// thumbnail for denser comparison beside native selection.
package struct CompactEntityRow<Context: View, Rail: View, Supplement: View>: View {
    package let title: String
    package var imageURL: URL? = nil
    package var symbol: CubbyIcon = .emptySlot
    package var emoji: String? = nil
    package var thumbnailSize: CGFloat = RecordRowMetrics.thumbnail
    package var titleIdentifier: String = ""
    package var titleLineLimit: Int? = RecordRowMetrics.titleLineLimit
    package var showsFallbackImage = true
    // Slots are built once in `init` and stored as values, so SwiftUI can compare a row with its
    // previous self and skip unchanged rows when the list's parent updates.
    private let context: Context
    private let rail: Rail
    private let supplement: Supplement
    @Environment(\.dynamicTypeSize) private var textSize
    @ScaledMetric(relativeTo: .subheadline) private var identityWidth: CGFloat = 120

    package init(
        title: String,
        imageURL: URL? = nil,
        symbol: CubbyIcon = .emptySlot,
        emoji: String? = nil,
        thumbnailSize: CGFloat = RecordRowMetrics.thumbnail,
        titleIdentifier: String = "",
        titleLineLimit: Int? = RecordRowMetrics.titleLineLimit,
        showsFallbackImage: Bool = true,
        @ViewBuilder context: () -> Context,
        @ViewBuilder rail: () -> Rail,
        @ViewBuilder supplement: () -> Supplement
    ) {
        self.title = title
        self.imageURL = imageURL
        self.symbol = symbol
        self.emoji = emoji
        self.thumbnailSize = thumbnailSize
        self.titleIdentifier = titleIdentifier
        self.titleLineLimit = titleLineLimit
        self.showsFallbackImage = showsFallbackImage
        self.context = context()
        self.rail = rail()
        self.supplement = supplement()
    }

    package var body: some View {
        HStack(
            alignment: textSize.isAccessibilitySize ? .top : .center,
            spacing: RecordRowMetrics.columnSpacing
        ) {
            if imageURL != nil || emoji != nil || showsFallbackImage {
                Thumb(url: imageURL, size: thumbnailSize, symbol: symbol, emoji: emoji)
            }
            VStack(alignment: .leading, spacing: 2) {
                // Accessibility sizes stack the rail under the title by type size alone, never
                // from measured geometry, so the row cannot feed its width back into state.
                let layout =
                    textSize.isAccessibilitySize
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
                    : AnyLayout(
                        RecordRowColumns(
                            spacing: RecordRowMetrics.columnSpacing, minimumIdentityWidth: identityWidth))
                layout {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(title)
                            .font(RecordRowMetrics.titleFont)
                            .foregroundStyle(CubbyTokens.foreground)
                            .lineLimit(textSize.isAccessibilitySize ? nil : titleLineLimit)
                            .truncationMode(.tail)
                            .accessibilityIdentifier(titleIdentifier)
                            .fixedSize(horizontal: false, vertical: true)
                        if Context.self != EmptyView.self {
                            context
                                .font(RecordRowMetrics.contextFont)
                                .foregroundStyle(.secondary)
                                .lineLimit(textSize.isAccessibilitySize ? nil : 1)
                                .truncationMode(.tail)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    // Each rail line is its own layout subview, so `RecordRowColumns` can align
                    // the lines trailing beside the title and leading once stacked under it.
                    if Rail.self != EmptyView.self { rail }
                }
                // Only the rail lines take these: the identity column sets its own styles.
                .font(.caption)
                .foregroundStyle(.secondary)
                if Supplement.self != EmptyView.self {
                    supplement
                        .font(.caption)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(.vertical, RecordRowMetrics.verticalPadding)
        .frame(maxWidth: .infinity, minHeight: RecordRowMetrics.minHeight, alignment: .leading)
        .contentShape(Rectangle())
    }
}

package extension CompactEntityRow where Supplement == EmptyView {
    init(
        title: String,
        imageURL: URL? = nil,
        symbol: CubbyIcon = .emptySlot,
        emoji: String? = nil,
        thumbnailSize: CGFloat = RecordRowMetrics.thumbnail,
        titleIdentifier: String = "",
        titleLineLimit: Int? = RecordRowMetrics.titleLineLimit,
        showsFallbackImage: Bool = true,
        @ViewBuilder context: () -> Context,
        @ViewBuilder rail: () -> Rail
    ) {
        self.init(
            title: title, imageURL: imageURL, symbol: symbol, emoji: emoji, thumbnailSize: thumbnailSize,
            titleIdentifier: titleIdentifier, titleLineLimit: titleLineLimit,
            showsFallbackImage: showsFallbackImage, context: context, rail: rail,
            supplement: { EmptyView() })
    }
}

package extension CompactEntityRow where Rail == EmptyView, Supplement == EmptyView {
    init(
        title: String,
        imageURL: URL? = nil,
        symbol: CubbyIcon = .emptySlot,
        emoji: String? = nil,
        thumbnailSize: CGFloat = RecordRowMetrics.thumbnail,
        titleIdentifier: String = "",
        titleLineLimit: Int? = RecordRowMetrics.titleLineLimit,
        showsFallbackImage: Bool = true,
        @ViewBuilder context: () -> Context
    ) {
        self.init(
            title: title, imageURL: imageURL, symbol: symbol, emoji: emoji, thumbnailSize: thumbnailSize,
            titleIdentifier: titleIdentifier, titleLineLimit: titleLineLimit,
            showsFallbackImage: showsFallbackImage, context: context, rail: { EmptyView() },
            supplement: { EmptyView() })
    }
}

package extension View {
    /// Shared plain, dense list chrome for standalone record lists (Browse, Search, Pickers, Board,
    /// Connected, Audit, Specialists).
    func recordListStyle() -> some View {
        self
            .listStyle(.plain)
            #if os(iOS)
                .environment(\.defaultMinListRowHeight, RecordRowMetrics.minHeight)
            #endif
    }

    /// Shared compact insets for every `CompactEntityRow` / `EntityRowView` inside a `List`.
    func recordListRowInsets(hasLeadingCommand: Bool = false) -> some View {
        listRowInsets(RecordRowMetrics.rowInsets(hasLeadingCommand: hasLeadingCommand))
    }
}

/// Shared record row geometry, also read by group headers and selection marks that align with it.
package enum RecordRowMetrics {
    package static let horizontalInset: CGFloat = CubbyTokens.Space.md
    package static let commandLeadingInset: CGFloat = 2
    package static let columnSpacing: CGFloat = CubbyTokens.Space.sm

    #if os(iOS)
        package static let thumbnail: CGFloat = 36
        package static let minHeight: CGFloat = CubbyTokens.rowHeight
        package static let verticalPadding: CGFloat = 4
        package static let titleFont = Font.subheadline.weight(.semibold)
        package static let contextFont = Font.caption
        package static let titleLineLimit = 2
    #else
        package static let thumbnail: CGFloat = 24
        package static let minHeight: CGFloat = CubbyTokens.rowHeight
        package static let verticalPadding: CGFloat = 4
        package static let titleFont = Font.subheadline.weight(.medium)
        package static let contextFont = Font.caption
        package static let titleLineLimit = 1
    #endif

    package static func rowInsets(hasLeadingCommand: Bool = false) -> EdgeInsets {
        EdgeInsets(
            top: 0,
            leading: hasLeadingCommand ? commandLeadingInset : horizontalInset,
            bottom: 0,
            trailing: horizontalInset)
    }
}

/// One declared rail column: a tabular primary value over an optional sub value.
package struct RecordRailCell: Identifiable, Hashable {
    package enum Tone: Hashable { case plain, muted, destructive }

    package let id: String
    /// The field label, spoken and shown at accessibility sizes where the column loses its header.
    package let label: String
    package let value: String?
    package let sub: String?
    package var tone: Tone = .plain

    package init(id: String, label: String, value: String?, sub: String?, tone: Tone = .plain) {
        self.id = id
        self.label = label
        self.value = value
        self.sub = sub
        self.tone = tone
    }

    package var hasContent: Bool { value != nil || sub != nil }
}

/// Up to two compact trailing rail columns. Empty cells are omitted rather than reserving width
/// for "—" placeholders, so rows keep full horizontal room for titles and context. At accessibility
/// sizes each populated column becomes one labeled wrapping line under the title.
package struct RecordRailColumns: View {
    package let cells: [RecordRailCell]
    @Environment(\.dynamicTypeSize) private var textSize
    @ScaledMetric(relativeTo: .subheadline) private var scale: CGFloat = 1

    package init(cells: [RecordRailCell]) {
        self.cells = cells
    }

    private var visible: [RecordRailCell] { cells.filter(\.hasContent) }

    package var body: some View {
        if visible.isEmpty {
            EmptyView()
        } else if textSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(visible) { cell in
                    // Concrete colors: the row's rail already sits in a secondary style, and a
                    // nested hierarchical `.secondary` would fade the line to tertiary.
                    let headline = cell.value.map { "\(cell.label) \($0)" }
                    let parts = [headline, cell.sub].compactMap { $0 }
                    let line =
                        headline == nil && !parts.isEmpty
                        ? "\(cell.label) \(parts[0])" : parts.joined(separator: " · ")
                    Text(line)
                        .foregroundStyle(
                            cell.tone == .destructive ? CubbyTokens.destructive : Color.secondary)
                }
            }
            .font(.footnote)
            .monospacedDigit()
            .fixedSize(horizontal: false, vertical: true)
        } else {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                ForEach(Array(visible.enumerated()), id: \.element.id) { index, cell in
                    VStack(alignment: .trailing, spacing: 1) {
                        if let value = cell.value {
                            Text(value)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(color(cell))
                        }
                        if let sub = cell.sub {
                            Text(sub)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .monospacedDigit()
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
                    .frame(
                        minWidth: visible.count > 1 && index == visible.count - 1 ? 52 * scale : nil,
                        alignment: .trailing)
                }
            }
        }
    }

    private func color(_ cell: RecordRailCell) -> Color {
        switch cell.tone {
        case .plain: cell.value == nil ? Color.secondary : Color.primary
        case .muted: Color.secondary
        case .destructive: CubbyTokens.destructive
        }
    }
}

/// Bound the rail during layout rather than updating state from the resulting geometry. The first
/// subview is the identity column; every later subview is one rail line, stacked with 1pt
/// spacing, aligned trailing beside the identity and leading when stacked under it.
///
/// The cache keeps each subview's ideal width and the last width's measurements, so
/// `placeSubviews` reuses what `sizeThatFits` measured instead of measuring every subview again.
private struct RecordRowColumns: Layout {
    let spacing: CGFloat
    let minimumIdentityWidth: CGFloat
    private let lineSpacing: CGFloat = 1
    /// The most the rail takes beside the title: half the row (DESIGN.md). The identity column
    /// still keeps `minimumIdentityWidth` or the rail stacks.
    private let railShare: CGFloat = 0.5

    struct Cache {
        var identityIdeal: CGFloat
        var railIdeal: CGFloat
        var measured: Measurement?
    }

    /// One width's split and the heights it produces.
    struct Measurement {
        let width: CGFloat
        let identityWidth: CGFloat
        let railWidth: CGFloat
        let stacked: Bool
        let identityHeight: CGFloat
        let railHeights: [CGFloat]
        let railHeight: CGFloat
    }

    private func railLines(_ subviews: Subviews) -> Subviews.SubSequence { subviews.dropFirst() }

    func makeCache(subviews: Subviews) -> Cache {
        Cache(
            identityIdeal: subviews.first?.sizeThatFits(.unspecified).width ?? 0,
            railIdeal: railLines(subviews).map { $0.sizeThatFits(.unspecified).width }.max() ?? 0,
            measured: nil)
    }

    func updateCache(_ cache: inout Cache, subviews: Subviews) {
        cache = makeCache(subviews: subviews)
    }

    private func measure(width proposed: CGFloat?, subviews: Subviews, cache: inout Cache) -> Measurement {
        let railIdeal = cache.railIdeal
        let ideal = cache.identityIdeal + (railIdeal > 0 ? spacing : 0) + railIdeal
        let width = max(0, proposed.flatMap { $0.isFinite ? $0 : nil } ?? ideal)
        if let measured = cache.measured, measured.width == width { return measured }

        let identityWidth: CGFloat
        let railWidth: CGFloat
        let stacked: Bool
        if railIdeal > 0 {
            // Move facts below identity only when keeping them beside the title would crush names.
            stacked = width - spacing - railIdeal < minimumIdentityWidth
            railWidth = min(railIdeal, stacked ? width : width * railShare)
            identityWidth = stacked ? width : max(0, width - spacing - railWidth)
        } else {
            (identityWidth, railWidth, stacked) = (width, 0, false)
        }
        let identityHeight = subviews[0].sizeThatFits(.init(width: identityWidth, height: nil)).height
        let railHeights =
            railWidth > 0
            ? railLines(subviews).map { $0.sizeThatFits(.init(width: railWidth, height: nil)).height } : []
        let measurement = Measurement(
            width: width, identityWidth: identityWidth, railWidth: railWidth, stacked: stacked,
            identityHeight: identityHeight, railHeights: railHeights,
            railHeight: railHeights.reduce(0, +) + lineSpacing * CGFloat(max(0, railHeights.count - 1)))
        cache.measured = measurement
        return measurement
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) -> CGSize {
        let m = measure(width: proposal.width, subviews: subviews, cache: &cache)
        guard m.railWidth > 0 else { return CGSize(width: m.identityWidth, height: m.identityHeight) }
        return CGSize(
            width: m.stacked ? m.identityWidth : m.identityWidth + spacing + m.railWidth,
            height: m.stacked ? m.identityHeight + 2 + m.railHeight : max(m.identityHeight, m.railHeight))
    }

    func placeSubviews(
        in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache
    ) {
        let m = measure(width: bounds.width, subviews: subviews, cache: &cache)
        subviews[0].place(
            at: bounds.origin, anchor: .topLeading,
            proposal: .init(width: m.identityWidth, height: nil))
        guard m.railWidth > 0 else {
            for line in railLines(subviews) {
                line.place(at: bounds.origin, anchor: .topLeading, proposal: .zero)
            }
            return
        }
        var y = bounds.minY
        if m.stacked { y += m.identityHeight + 2 }
        let proposal = ProposedViewSize(width: m.railWidth, height: nil)
        for (line, height) in zip(railLines(subviews), m.railHeights) {
            line.place(
                at: CGPoint(x: m.stacked ? bounds.minX : bounds.maxX, y: y),
                anchor: m.stacked ? .topLeading : .topTrailing, proposal: proposal)
            y += height + lineSpacing
        }
    }
}
