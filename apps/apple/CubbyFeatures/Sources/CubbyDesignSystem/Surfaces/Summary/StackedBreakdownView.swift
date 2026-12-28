import SwiftUI

/// One row of a breakdown: a vendor, a cost type, a sub-project or a funder.
package struct SummaryBreakdownRow: Identifiable, Hashable {
    package let id: String
    package let label: String
    package let value: Double
    package let valueText: String
    package let tone: SummaryTone
    package var detail: String?
    package var isFloor: Bool

    package init(
        id: String? = nil, label: String, value: Double, valueText: String, tone: SummaryTone,
        detail: String? = nil, isFloor: Bool = false
    ) {
        self.id = id ?? label
        self.label = label
        self.value = value
        self.valueText = valueText
        self.tone = tone
        self.detail = detail
        self.isFloor = isFloor
    }
}

/// A proportional segmented bar over aligned rows: each row's swatch, label, share and mono value,
/// then a total under a hairline. The bar and the rows read as one: a segment read on the bar marks
/// its row and the other way round. A row the caller gives an action for opens its record. Rows past
/// `limit` fold behind "Show all" rather than shrinking slivers.
package struct StackedBreakdownView: View {
    private let title: String?
    private let rows: [SummaryBreakdownRow]
    private let totalLabel: String
    private let totalText: String?
    private let limit: Int
    private let canOpen: (SummaryBreakdownRow) -> Bool
    private let onSelect: ((SummaryBreakdownRow) -> Void)?
    @State private var selection = MarkSelection()
    @State private var expanded = false

    package init(
        title: String? = nil, rows: [SummaryBreakdownRow], totalLabel: String = "Total",
        totalText: String? = nil, limit: Int = 6,
        canOpen: @escaping (SummaryBreakdownRow) -> Bool = { _ in true },
        onSelect: ((SummaryBreakdownRow) -> Void)? = nil
    ) {
        self.title = title
        self.rows = rows
        self.totalLabel = totalLabel
        self.totalText = totalText
        self.limit = limit
        self.canOpen = canOpen
        self.onSelect = onSelect
    }

    private var total: Double { rows.reduce(0) { $0 + max($1.value, 0) } }
    /// A segment read on the bar shows its row even while the list is folded.
    private var shown: [SummaryBreakdownRow] {
        expanded
            ? rows
            : rows.enumerated().filter { $0.offset < limit || $0.element.id == selection.active }
                .map(\.element)
    }

    package var body: some View {
        if !rows.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                if let title { CubbySectionHeader(title, style: .editorial) }
                AllocationBar(
                    segments: rows.map {
                        SummarySplitSegment(
                            $0.label, value: max($0.value, 0), valueText: $0.valueText, tone: $0.tone,
                            id: $0.id)
                    },
                    label: title ?? "Breakdown", selection: $selection)
                VStack(spacing: 0) {
                    ForEach(shown) { row in
                        let opens = onSelect != nil && canOpen(row)
                        BreakdownRowView(
                            // A credit is not a share of what was spent.
                            row: row,
                            share: total > 0 && row.value >= 0
                                ? AllocationBar.share(row.value, of: total) : nil,
                            highlighted: selection.active == row.id, opens: opens
                        ) {
                            if opens { onSelect?(row) } else { selection.toggle(row.id) }
                        }
                        .onHover { inside in
                            if inside {
                                selection.preview(row.id)
                            } else if selection.preview == row.id {
                                selection.preview(nil)
                            }
                        }
                        SheetCardDivider(inset: 0)
                    }
                }
                if rows.count > limit {
                    Button(expanded ? "Show fewer" : "Show all \(rows.count)") { expanded.toggle() }
                        .buttonStyle(.borderless)
                        .font(.caption)
                        .frame(minHeight: CubbyTokens.hitTarget)
                }
                if let totalText {
                    HStack {
                        Text(totalLabel).font(.cubbyTitle)
                        Spacer(minLength: CubbyTokens.Space.sm)
                        Text(totalText).font(.cubbyData.weight(.semibold))
                    }
                    .foregroundStyle(CubbyTokens.foreground)
                    .accessibilityElement(children: .combine)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

private struct BreakdownRowView: View {
    let row: SummaryBreakdownRow
    let share: String?
    let highlighted: Bool
    let opens: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: CubbyTokens.Space.sm) {
                SummarySwatch(color: row.tone.color)
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(row.label)
                        .font(.subheadline)
                        .foregroundStyle(opens ? CubbyTokens.interaction : CubbyTokens.foreground)
                        .lineLimit(2)
                    if let detail = row.detail, !detail.isEmpty {
                        Text(detail).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary).lineLimit(
                            1)
                    }
                }
                Spacer(minLength: CubbyTokens.Space.sm)
                if let share {
                    Text(share)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                HStack(spacing: CubbyTokens.Space.xs) {
                    Text(row.valueText).font(.cubbyData).foregroundStyle(CubbyTokens.foreground)
                    if row.isFloor { SummaryFloorMarker() }
                }
            }
            .padding(.vertical, CubbyTokens.Space.xs)
            .frame(minHeight: CubbyTokens.hitTarget)
            .background(highlighted ? CubbyTokens.well : .clear)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(highlighted ? .isSelected : [])
    }
}
