import SwiftUI

/// One visual row for entity records and event projections. Callers own data and navigation:
/// a navigable row wraps the whole row in its one link, never a link on the title. A row
/// command sits beside that link, outside it. The row owns thumbnail fallback, identity/context,
/// the trailing rail, and wrapping geometry.
///
/// The Sunroom compact two-line + data-ink row: iPhone rows are 56 points with a 40-point
/// thumbnail (never below the 44-point touch target); Mac rows are 40 points with a 28-point
/// thumbnail for denser comparison beside native selection.
struct CompactEntityRow<Context: View, Rail: View, Supplement: View>: View {
    let title: String
    var imageURL: URL? = nil
    var symbol: String = "square.dashed"
    var emoji: String? = nil
    var thumbnailSize: CGFloat = RecordRowMetrics.thumbnail
    var titleIdentifier: String = ""
    var titleLineLimit: Int? = RecordRowMetrics.titleLineLimit
    var showsFallbackImage = true
    @ViewBuilder var context: () -> Context
    @ViewBuilder var rail: () -> Rail
    @ViewBuilder var supplement: () -> Supplement
    @Environment(\.dynamicTypeSize) private var textSize
    @ScaledMetric(relativeTo: .subheadline) private var identityWidth: CGFloat = 120

    var body: some View {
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
                            context()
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
                    if Rail.self != EmptyView.self { rail() }
                }
                // Only the rail lines take these: the identity column sets its own styles.
                .font(.caption)
                .foregroundStyle(.secondary)
                if Supplement.self != EmptyView.self {
                    supplement()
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

extension CompactEntityRow where Supplement == EmptyView {
    init(
        title: String,
        imageURL: URL? = nil,
        symbol: String = "square.dashed",
        emoji: String? = nil,
        thumbnailSize: CGFloat = RecordRowMetrics.thumbnail,
        titleIdentifier: String = "",
        titleLineLimit: Int? = RecordRowMetrics.titleLineLimit,
        showsFallbackImage: Bool = true,
        @ViewBuilder context: @escaping () -> Context,
        @ViewBuilder rail: @escaping () -> Rail
    ) {
        self.init(
            title: title, imageURL: imageURL, symbol: symbol, emoji: emoji, thumbnailSize: thumbnailSize,
            titleIdentifier: titleIdentifier, titleLineLimit: titleLineLimit,
            showsFallbackImage: showsFallbackImage, context: context, rail: rail,
            supplement: { EmptyView() })
    }
}

extension CompactEntityRow where Rail == EmptyView, Supplement == EmptyView {
    init(
        title: String,
        imageURL: URL? = nil,
        symbol: String = "square.dashed",
        emoji: String? = nil,
        thumbnailSize: CGFloat = RecordRowMetrics.thumbnail,
        titleIdentifier: String = "",
        titleLineLimit: Int? = RecordRowMetrics.titleLineLimit,
        showsFallbackImage: Bool = true,
        @ViewBuilder context: @escaping () -> Context
    ) {
        self.init(
            title: title, imageURL: imageURL, symbol: symbol, emoji: emoji, thumbnailSize: thumbnailSize,
            titleIdentifier: titleIdentifier, titleLineLimit: titleLineLimit,
            showsFallbackImage: showsFallbackImage, context: context, rail: { EmptyView() },
            supplement: { EmptyView() })
    }
}

extension View {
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
enum RecordRowMetrics {
    static let horizontalInset: CGFloat = CubbyTokens.Space.md
    static let commandLeadingInset: CGFloat = 2
    static let columnSpacing: CGFloat = CubbyTokens.Space.sm

    #if os(iOS)
        static let thumbnail: CGFloat = 40
        static let minHeight: CGFloat = 56
        static let verticalPadding: CGFloat = 6
        static let titleFont = Font.subheadline.weight(.semibold)
        static let contextFont = Font.caption
        static let titleLineLimit = 2
    #else
        static let thumbnail: CGFloat = 28
        static let minHeight: CGFloat = 40
        static let verticalPadding: CGFloat = 4
        static let titleFont = Font.subheadline.weight(.medium)
        static let contextFont = Font.caption
        static let titleLineLimit = 1
    #endif

    static func rowInsets(hasLeadingCommand: Bool = false) -> EdgeInsets {
        EdgeInsets(
            top: 0,
            leading: hasLeadingCommand ? commandLeadingInset : horizontalInset,
            bottom: 0,
            trailing: horizontalInset)
    }
}

/// One declared rail column: a tabular primary value over an optional sub value.
struct RecordRailCell: Identifiable, Hashable {
    enum Tone: Hashable { case plain, muted, destructive }

    let id: String
    /// The field label, spoken and shown at accessibility sizes where the column loses its header.
    let label: String
    let value: String?
    let sub: String?
    var tone: Tone = .plain

    var hasContent: Bool { value != nil || sub != nil }
}

/// Up to two compact trailing rail columns. Empty cells are omitted rather than reserving width
/// for "—" placeholders, so rows keep full horizontal room for titles and context. At accessibility
/// sizes each populated column becomes one labeled wrapping line under the title.
struct RecordRailColumns: View {
    let cells: [RecordRailCell]
    @Environment(\.dynamicTypeSize) private var textSize
    @ScaledMetric(relativeTo: .subheadline) private var scale: CGFloat = 1

    private var visible: [RecordRailCell] { cells.filter(\.hasContent) }

    var body: some View {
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
private struct RecordRowColumns: Layout {
    let spacing: CGFloat
    let minimumIdentityWidth: CGFloat
    private let lineSpacing: CGFloat = 1
    /// The most the rail takes beside the title. Above the old 42% so a money column stays whole;
    /// the identity column still keeps `minimumIdentityWidth` or the rail stacks.
    private let railShare: CGFloat = 0.6

    private func railLines(_ subviews: Subviews) -> Subviews.SubSequence { subviews.dropFirst() }

    private func widths(proposal: ProposedViewSize, subviews: Subviews) -> (
        identity: CGFloat, rail: CGFloat, stacked: Bool
    ) {
        let railIdeal = railLines(subviews).map { $0.sizeThatFits(.unspecified).width }.max() ?? 0
        let ideal = subviews[0].sizeThatFits(.unspecified).width + (railIdeal > 0 ? spacing : 0) + railIdeal
        let width = max(0, proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? ideal)
        guard railIdeal > 0 else { return (width, 0, false) }
        // Move facts below identity only when keeping them beside the title would crush names.
        let stacked = width - spacing - railIdeal < minimumIdentityWidth
        let rail = min(railIdeal, stacked ? width : width * railShare)
        return (stacked ? width : max(0, width - spacing - rail), rail, stacked)
    }

    private func railHeight(_ subviews: Subviews, width: CGFloat) -> CGFloat {
        let lines = railLines(subviews)
        let heights = lines.map { $0.sizeThatFits(.init(width: width, height: nil)).height }
        return heights.reduce(0, +) + lineSpacing * CGFloat(max(0, heights.count - 1))
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let (identityWidth, railWidth, stacked) = widths(proposal: proposal, subviews: subviews)
        let identity = subviews[0].sizeThatFits(.init(width: identityWidth, height: nil))
        guard railWidth > 0 else { return CGSize(width: identityWidth, height: identity.height) }
        let rail = railHeight(subviews, width: railWidth)
        return CGSize(
            width: stacked ? identityWidth : identityWidth + spacing + railWidth,
            height: stacked ? identity.height + 2 + rail : max(identity.height, rail))
    }

    func placeSubviews(
        in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()
    ) {
        let (identityWidth, railWidth, stacked) = widths(
            proposal: .init(width: bounds.width, height: nil), subviews: subviews)
        subviews[0].place(
            at: bounds.origin, anchor: .topLeading,
            proposal: .init(width: identityWidth, height: nil))
        guard railWidth > 0 else {
            for line in railLines(subviews) {
                line.place(at: bounds.origin, anchor: .topLeading, proposal: .zero)
            }
            return
        }
        var y = bounds.minY
        if stacked {
            y += subviews[0].sizeThatFits(.init(width: identityWidth, height: nil)).height + 2
        }
        let proposal = ProposedViewSize(width: railWidth, height: nil)
        for line in railLines(subviews) {
            let height = line.sizeThatFits(proposal).height
            line.place(
                at: CGPoint(x: stacked ? bounds.minX : bounds.maxX, y: y),
                anchor: stacked ? .topLeading : .topTrailing, proposal: proposal)
            y += height + lineSpacing
        }
    }
}
