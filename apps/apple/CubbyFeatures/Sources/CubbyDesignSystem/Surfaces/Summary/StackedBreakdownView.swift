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
/// then a total under a hairline. Tapping a row highlights its segment; the caller may also open
/// the row's record. Rows past `limit` fold into a "+N more" line rather than shrinking slivers.
package struct StackedBreakdownView: View {
    private let title: String?
    private let rows: [SummaryBreakdownRow]
    private let totalLabel: String
    private let totalText: String?
    private let limit: Int
    private let onSelect: ((SummaryBreakdownRow) -> Void)?
    @State private var highlighted: String?

    package init(
        title: String? = nil, rows: [SummaryBreakdownRow], totalLabel: String = "Total",
        totalText: String? = nil, limit: Int = 6, onSelect: ((SummaryBreakdownRow) -> Void)? = nil
    ) {
        self.title = title
        self.rows = rows
        self.totalLabel = totalLabel
        self.totalText = totalText
        self.limit = limit
        self.onSelect = onSelect
    }

    private var total: Double { rows.reduce(0) { $0 + max($1.value, 0) } }
    private var shown: [SummaryBreakdownRow] { Array(rows.prefix(limit)) }

    package var body: some View {
        if !rows.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                if let title { SummaryBlockHeader(title) }
                SummaryProportionBar(
                    segments: rows.map {
                        SummarySplitSegment(
                            $0.label, value: max($0.value, 0), valueText: $0.valueText, tone: $0.tone,
                            id: $0.id)
                    },
                    highlighted: highlighted
                )
                .environment(\.summaryProportionLegendHidden, true)
                VStack(spacing: 0) {
                    ForEach(shown) { row in
                        BreakdownRowView(
                            row: row, share: total > 0 ? max(row.value, 0) / total : nil,
                            highlighted: highlighted == row.id
                        ) {
                            highlighted = highlighted == row.id ? nil : row.id
                            onSelect?(row)
                        }
                        SheetCardDivider(inset: 0)
                    }
                }
                if rows.count > limit {
                    Text("+\(rows.count - limit) more")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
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
    let share: Double?
    let highlighted: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: CubbyTokens.Space.sm) {
                SummarySwatch(color: row.tone.color)
                VStack(alignment: .leading, spacing: 1) {
                    Text(row.label)
                        .font(.subheadline)
                        .foregroundStyle(CubbyTokens.foreground)
                        .lineLimit(2)
                    if let detail = row.detail, !detail.isEmpty {
                        Text(detail).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary).lineLimit(
                            1)
                    }
                }
                Spacer(minLength: CubbyTokens.Space.sm)
                if let share {
                    Text(share.formatted(.percent.precision(.fractionLength(0))))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                HStack(spacing: 3) {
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

extension EnvironmentValues {
    /// A breakdown draws its own aligned rows, so its proportion bar hides the inline legend.
    @Entry var summaryProportionLegendHidden = false
}
