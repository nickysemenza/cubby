import SwiftUI

/// Parts of one whole on a single bar, optionally against a marker (an estimate). Reading a part
/// dims the rest; `scale` past the parts' sum leaves the remainder as open track.
package struct AllocationBar: View {
    private let segments: [SummarySplitSegment]
    private let label: String
    private let marker: Double?
    @Binding private var selection: MarkSelection
    @ScaledMetric(relativeTo: .caption) private var height: CGFloat = 10
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private static let gap: CGFloat = 1

    package init(
        segments: [SummarySplitSegment], label: String, marker: Double? = nil,
        selection: Binding<MarkSelection>
    ) {
        self.segments = segments.filter { $0.value > 0 }
        self.label = label
        self.marker = marker
        _selection = selection
    }

    private var total: Double { segments.reduce(0) { $0 + $1.value } }
    private var scale: Double { max(total, marker ?? 0) }

    /// The parts' runs. The open remainder takes its own share so the marker stays in proportion.
    private func frames(_ width: CGFloat) -> [ClosedRange<Double>] {
        MarkGeometry.frames(
            weights: segments.map(\.value) + [scale - total], width: width, gap: Self.gap)
    }

    package var body: some View {
        Canvas { context, size in
            context.fill(
                Path(roundedRect: CGRect(origin: .zero, size: size), cornerRadius: 2),
                with: .color(CubbyTokens.hairline))
            for (segment, frame) in zip(segments, frames(size.width)) {
                let dimmed = selection.active != nil && selection.active != segment.id
                context.fill(
                    Path(
                        CGRect(
                            x: frame.lowerBound, y: 0, width: frame.upperBound - frame.lowerBound,
                            height: size.height)),
                    with: .color(segment.tone.color.opacity(dimmed ? 0.35 : 1)))
            }
            if let marker, scale > 0 {
                let x = min(max(size.width * marker / scale, 1), size.width - 1)
                context.fill(
                    Path(CGRect(x: x - 1, y: 0, width: 2, height: size.height)),
                    with: .color(CubbyTokens.foreground))
            }
        }
        .animation(reduceMotion ? nil : .snappy(duration: 0.2), value: segments)
        .frame(height: height)
        .frame(minHeight: CubbyTokens.hitTarget)
        .markReading(
            $selection, ids: segments.map(\.id), label: label,
            spoken: { id in
                segments.first { $0.id == id }.map(reading)
                    ?? segments.map(reading).joined(separator: "; ")
            },
            locate: { point, size in
                let parts = Array(frames(size.width).prefix(segments.count))
                return MarkGeometry.index(at: point.x, in: parts).map { segments[$0].id }
            })
    }

    private func reading(_ segment: SummarySplitSegment) -> String {
        "\(segment.label), \(segment.valueText), \(Self.share(segment.value, of: total))"
    }

    /// A part's share in words; a sliver reads `<1%`, never `0%`.
    package nonisolated static func share(_ value: Double, of total: Double) -> String {
        guard total > 0, value > 0 else { return "0%" }
        let percent = value / total * 100
        return percent < 1 ? "<1%" : "\(Int(percent.rounded()))%"
    }
}

/// Ranked amounts as aligned rows: label, a bar from one shared zero, then the value. Negative
/// amounts run left of zero. A row the caller gives an action for is the link to its record.
package struct RankedBar: Identifiable, Hashable {
    package let id: String
    package let label: String
    package let value: Double
    package let valueText: String
    package let color: Color

    package init(id: String, label: String, value: Double, valueText: String, color: Color) {
        self.id = id
        self.label = label
        self.value = value
        self.valueText = valueText
        self.color = color
    }
}

package struct RankedBarRow: View {
    private let bar: RankedBar
    private let domain: ClosedRange<Double>
    private let linked: Bool
    @ScaledMetric(relativeTo: .caption) private var height: CGFloat = 6
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    package init(bar: RankedBar, domain: ClosedRange<Double>, linked: Bool = false) {
        self.bar = bar
        self.domain = domain
        self.linked = linked
    }

    /// One scale for every row, always holding zero.
    package nonisolated static func domain(_ values: [Double]) -> ClosedRange<Double> {
        let low = min(values.min() ?? 0, 0)
        let high = max(values.max() ?? 0, 0)
        return low == high ? 0...1 : low...high
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            let heading =
                dynamicTypeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 1))
                : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm))
            heading {
                Text(bar.label)
                    .foregroundStyle(linked ? CubbyTokens.interaction : CubbyTokens.foreground)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(bar.valueText).monospacedDigit().foregroundStyle(CubbyTokens.foreground)
            }
            .font(.subheadline)
            track
        }
        .padding(.vertical, 2)
        .frame(minHeight: linked ? CubbyTokens.hitTarget : nil)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var track: some View {
        Canvas { context, size in
            let span = domain.upperBound - domain.lowerBound
            guard span > 0 else { return }
            let x = { (value: Double) in size.width * (value - domain.lowerBound) / span }
            let start = x(min(bar.value, 0))
            let end = x(max(bar.value, 0))
            context.fill(
                Path(CGRect(x: 0, y: size.height - 1, width: size.width, height: 1)),
                with: .color(CubbyTokens.hairline))
            if end > start {
                context.fill(
                    Path(
                        roundedRect: CGRect(x: start, y: 0, width: max(end - start, 1), height: size.height),
                        cornerRadius: 1),
                    with: .color(bar.color))
            }
            if domain.lowerBound < 0 {
                context.fill(
                    Path(CGRect(x: x(0) - 0.5, y: 0, width: 1, height: size.height)),
                    with: .color(CubbyTokens.hairlineStrong))
            }
        }
        .frame(height: height)
        .accessibilityHidden(true)
    }
}
