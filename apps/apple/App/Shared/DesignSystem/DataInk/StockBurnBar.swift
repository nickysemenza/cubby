import SwiftUI

/// Inline data ink for a stocked item: a short bar showing how much is left against its par, with
/// an optional days-left countdown. Low stock turns the fill and countdown terracotta (urgency);
/// the words carry the meaning, so colour is never the only channel.
struct StockBurnBar: View {
    /// Fraction remaining, 0...1.
    let fraction: Double
    var daysLeft: Int? = nil
    /// Below this fraction the bar reads as low.
    var lowThreshold: Double = 0.25
    var width: CGFloat = 56

    private var clamped: Double { min(max(fraction, 0), 1) }
    private var isLow: Bool { clamped <= lowThreshold }

    var body: some View {
        HStack(spacing: CubbyTokens.Space.xs + 2) {
            Capsule()
                .fill(CubbyTokens.well)
                .overlay(alignment: .leading) {
                    Capsule()
                        .fill(isLow ? CubbyTokens.urgency : CubbyTokens.positive)
                        .frame(width: max(3, width * clamped))
                }
                .overlay(Capsule().strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth))
                .frame(width: width, height: 5)
            if let daysLeft {
                Text(daysLeft <= 0 ? "out" : "\(daysLeft)d")
                    .font(.caption2.weight(.medium).monospacedDigit())
                    .foregroundStyle(isLow ? CubbyTokens.urgency : CubbyTokens.graphiteSecondary)
            }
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
