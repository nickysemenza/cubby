import SwiftUI

/// Inline data ink for a stocked item: a short bar showing how much is left against its par, with
/// an optional days-left countdown. Low stock turns the fill and countdown terracotta (urgency);
/// the words carry the meaning, so colour is never the only channel.
package struct StockBurnBar: View {
    /// Fraction remaining, 0...1.
    package let fraction: Double
    package var daysLeft: Int? = nil
    /// Below this fraction the bar reads as low.
    package var lowThreshold: Double = 0.25
    package var width: CGFloat = 56

    package init(fraction: Double, daysLeft: Int? = nil, lowThreshold: Double = 0.25, width: CGFloat = 56) {
        self.fraction = fraction
        self.daysLeft = daysLeft
        self.lowThreshold = lowThreshold
        self.width = width
    }

    /// The countdown column's width, reserved on every bar so bars line up across rows whether
    /// or not a row has a countdown, and scaled with the caption text it holds.
    @ScaledMetric(relativeTo: .caption2) private var daysWidth: CGFloat = 26
    @ScaledMetric(relativeTo: .caption2) private var barHeight: CGFloat = 5

    private var clamped: Double { min(max(fraction, 0), 1) }
    private var isLow: Bool { clamped <= lowThreshold }

    package var body: some View {
        HStack(spacing: CubbyTokens.Space.xs + 2) {
            Capsule()
                .fill(CubbyTokens.well)
                .overlay(alignment: .leading) {
                    // An empty bar draws no fill at all rather than a stub that reads as "a little".
                    if clamped > 0 {
                        Capsule()
                            .fill(isLow ? CubbyTokens.urgency : CubbyTokens.positive)
                            .frame(width: max(barHeight, width * clamped))
                    }
                }
                .overlay(Capsule().strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth))
                .frame(width: width, height: barHeight)
            Text(daysLeft.map { $0 <= 0 ? "out" : "\($0)d" } ?? "")
                .font(.caption2.weight(.medium).monospacedDigit())
                .foregroundStyle(isLow ? CubbyTokens.urgency : CubbyTokens.graphiteSecondary)
                .lineLimit(1)
                .frame(minWidth: daysWidth, alignment: .trailing)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText)
    }

    private var accessibilityText: String {
        let percent = Int((clamped * 100).rounded())
        let days = daysLeft.map { $0 <= 0 ? ", out of stock" : ", \($0) days left" } ?? ""
        return "\(percent)% left\(days)\(isLow ? ", low" : "")"
    }
}
