import SwiftUI

/// Parts of one whole on a single bar, optionally against a marker (an estimate). Reading a part
/// dims the rest; `scale` past the parts' sum leaves the remainder as open track.
package struct AllocationBar: View {
    private let segments: [SummarySplitSegment]
    private let label: String
    private let marker: Double?
    @Binding private var selection: MarkSelection
    @ScaledMetric(relativeTo: .caption) private var height: CGFloat = 10
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
    @Environment(\.previewReduceMotion) private var previewReduceMotion
    private static let gap: CGFloat = 1

    private var reduceMotion: Bool { systemReduceMotion || previewReduceMotion }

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
        // Each part is its own view, so a live or filtered change slides to its new width.
        GeometryReader { geometry in
            let width = geometry.size.width
            ZStack(alignment: .topLeading) {
                CubbyTokens.hairline
                ForEach(Array(zip(segments, frames(width))), id: \.0.id) { segment, frame in
                    Rectangle()
                        .fill(segment.tone.color)
                        .frame(width: frame.upperBound - frame.lowerBound)
                        .offset(x: frame.lowerBound)
                        .opacity(selection.active == nil || selection.active == segment.id ? 1 : 0.35)
                }
                if let marker,
                    let offset = Self.markerOffset(marker: marker, scale: scale, width: width)
                {
                    Rectangle()
                        .fill(CubbyTokens.foreground)
                        .frame(width: 2)
                        .offset(x: offset)
                }
            }
        }
        // token-ok: micro-geometry corner radius smaller than chip token
        .clipShape(RoundedRectangle(cornerRadius: 2))
        .animation(reduceMotion ? nil : .snappy(duration: 0.25), value: segments)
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

    /// Horizontal offset for the 2pt marker, or `nil` when the track is too narrow to place it.
    package nonisolated static func markerOffset(
        marker: Double, scale: Double, width: CGFloat
    ) -> CGFloat? {
        guard scale > 0, width >= 2 else { return nil }
        return min(max(width * marker / scale - 1, 0), max(0, width - 2))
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
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
    @Environment(\.previewReduceMotion) private var previewReduceMotion

    private var reduceMotion: Bool { systemReduceMotion || previewReduceMotion }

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
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                Text(bar.label)
                    .foregroundStyle(linked ? CubbyTokens.interaction : CubbyTokens.foreground)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(bar.valueText).monospacedDigit().foregroundStyle(CubbyTokens.foreground)
            }
            .font(.subheadline)
            track
        }
        .padding(.vertical, CubbyTokens.Space.xs)
        .frame(minHeight: linked ? CubbyTokens.hitTarget : nil)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var track: some View {
        GeometryReader { geometry in
            let span = domain.upperBound - domain.lowerBound
            let x = { (value: Double) in
                span > 0 ? geometry.size.width * (value - domain.lowerBound) / span : 0
            }
            let start = x(min(bar.value, 0))
            let end = x(max(bar.value, 0))
            ZStack(alignment: .topLeading) {
                Rectangle().fill(CubbyTokens.hairline)
                    .frame(height: 1)
                    .frame(maxHeight: .infinity, alignment: .bottom)
                if end > start {
                    // token-ok: micro-geometry corner radius smaller than chip token
                    RoundedRectangle(cornerRadius: 1).fill(bar.color)
                        .frame(width: max(end - start, 1))
                        .offset(x: start)
                }
                if domain.lowerBound < 0 {
                    Rectangle().fill(CubbyTokens.hairlineStrong)
                        .frame(width: 1)
                        .offset(x: x(0) - 0.5)
                }
            }
        }
        .frame(height: height)
        .animation(reduceMotion ? nil : .snappy(duration: 0.25), value: domain)
        .animation(reduceMotion ? nil : .snappy(duration: 0.25), value: bar.value)
        .accessibilityHidden(true)
    }
}
