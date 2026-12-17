import SwiftUI

/// One proportional segment of a split bar: who funded what, actual against committed.
package struct SummarySplitSegment: Identifiable, Hashable {
    package let id: String
    package let label: String
    package let value: Double
    package let valueText: String
    package let tone: SummaryTone

    package init(_ label: String, value: Double, valueText: String, tone: SummaryTone, id: String? = nil) {
        self.id = id ?? label
        self.label = label
        self.value = value
        self.valueText = valueText
        self.tone = tone
    }
}

/// The calm figure strip: one large regular-weight mono hero figure and at most three secondary
/// figures parted by hairlines, never boxed. An optional proportional split bar sits beneath.
/// Wide layouts keep everything on one line; narrow ones put the secondaries under the hero.
package struct HeroFigureStripView: View {
    private let hero: SummaryFigure
    private let secondary: [SummaryFigure]
    private let split: [SummarySplitSegment]
    private let splitCaption: String?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    package init(
        hero: SummaryFigure, secondary: [SummaryFigure] = [], split: [SummarySplitSegment] = [],
        splitCaption: String? = nil
    ) {
        self.hero = hero
        self.secondary = Array(secondary.prefix(3))
        self.split = split
        self.splitCaption = splitCaption
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            if dynamicTypeSize.isAccessibilitySize {
                stacked
            } else {
                ViewThatFits(in: .horizontal) {
                    oneLine
                    stacked
                }
            }
            if split.contains(where: { $0.value > 0 }) {
                SummaryProportionBar(segments: split, caption: splitCaption)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var oneLine: some View {
        HStack(alignment: .top, spacing: CubbyTokens.Space.lg) {
            SummaryFigureCell(figure: hero, prominent: true)
            ForEach(secondary) { figure in
                SummaryVerticalRule()
                SummaryFigureCell(figure: figure, prominent: false)
            }
        }
        .fixedSize(horizontal: true, vertical: false)
    }

    private var stacked: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            SummaryFigureCell(figure: hero, prominent: true)
            if !secondary.isEmpty {
                SummaryRule()
                secondaryRow
            }
        }
    }

    @ViewBuilder private var secondaryRow: some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                ForEach(secondary) { SummaryFigureCell(figure: $0, prominent: false) }
            }
        } else {
            HStack(alignment: .top, spacing: CubbyTokens.Space.md) {
                ForEach(Array(secondary.enumerated()), id: \.element.id) { index, figure in
                    if index > 0 { SummaryVerticalRule() }
                    SummaryFigureCell(figure: figure, prominent: false)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }
}

/// One labelled figure: a quiet label, the value (hero size or secondary), and a context line.
private struct SummaryFigureCell: View {
    let figure: SummaryFigure
    let prominent: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            AttributeLabel(figure.label, icon: figure.icon).cubbyEyebrow().lineLimit(1)
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                Text(figure.value)
                    .font(prominent ? .cubbyFigure : .cubbyData)
                    .foregroundStyle(figure.tone?.color ?? CubbyTokens.foreground)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                    .accessibilityLabel(figure.spokenValue ?? figure.value)
                if figure.isFloor { SummaryFloorMarker() }
            }
            if let context = figure.context, !context.isEmpty {
                Text(context)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .lineLimit(2)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// The hairline between two figures on one line.
struct SummaryVerticalRule: View {
    var body: some View {
        Rectangle()
            .fill(CubbyTokens.hairline)
            .frame(width: CubbyTokens.hairlineWidth)
            .frame(maxHeight: .infinity)
            .accessibilityHidden(true)
    }
}

/// A thin proportional bar with a legend: each segment's share of the whole, with its label and
/// value. Reading a segment (hover, tap, arrows) names its share beneath and quiets the others; the
/// legend always carries the same values in words.
package struct SummaryProportionBar: View {
    private let segments: [SummarySplitSegment]
    private let caption: String?
    private let label: String
    @State private var selection = MarkSelection()

    package init(segments: [SummarySplitSegment], caption: String? = nil, label: String = "Split") {
        self.segments = segments.filter { $0.value > 0 }
        self.caption = caption
        self.label = label
    }

    private var total: Double { segments.reduce(0) { $0 + $1.value } }
    private var active: SummarySplitSegment? { segments.first { $0.id == selection.active } }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            AllocationBar(segments: segments, label: label, selection: $selection)
            legend
            if let line = reading ?? caption, !line.isEmpty {
                Text(line).font(.caption.monospacedDigit()).foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }

    private var reading: String? {
        active.map { "\($0.label) · \(AllocationBar.share($0.value, of: total)) of the total" }
    }

    private var legend: some View {
        WrappingFactsLayout(spacing: CubbyTokens.Space.md) {
            ForEach(segments) { segment in
                HStack(spacing: CubbyTokens.Space.xs) {
                    SummarySwatch(color: segment.tone.color)
                    Text(segment.label).font(.caption).foregroundStyle(CubbyTokens.foregroundSecondary)
                    Text(segment.valueText).font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.foreground)
                }
                .opacity(active == nil || active?.id == segment.id ? 1 : 0.5)
                .accessibilityElement(children: .combine)
            }
        }
    }
}

/// A small square colour key beside a legend label.
package struct SummarySwatch: View {
    package let color: Color

    package init(color: Color) {
        self.color = color
    }

    package var body: some View {
        RoundedRectangle(cornerRadius: 2, style: .continuous)
            .fill(color)
            .frame(width: 8, height: 8)
            .accessibilityHidden(true)
    }
}
