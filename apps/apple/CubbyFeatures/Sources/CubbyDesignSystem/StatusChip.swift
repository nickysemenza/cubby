import CubbyKit
import SwiftUI

/// A compact condition, always spelled out in words as well as color: a 1px semantic border over a
/// quiet tint, led by its semantic glyph. Category options keep foreground label ink and a
/// matching tinted surface and glyph. Domain identity is a separate mark.
package struct StatusChip: View {
    package enum Tone {
        case neutral
        case positive
        case warning
        case destructive

        package var color: Color {
            switch self {
            case .neutral: FieldGuideTokens.graphiteSecondary
            case .positive: FieldGuideTokens.positive
            case .warning: FieldGuideTokens.warning
            case .destructive: FieldGuideTokens.destructive
            }
        }
    }

    package let text: String
    package var tone: Tone = .neutral
    package var color: Color? = nil
    /// The option's SF Symbol (`LabeledOption.glyph`).
    package var symbol: String? = nil
    /// A kind rather than a state (`LabeledOption.role == "category"`).
    package var category = false

    package init(
        text: String,
        tone: Tone = .neutral,
        color: Color? = nil,
        symbol: String? = nil,
        category: Bool = false
    ) {
        self.text = text
        self.tone = tone
        self.color = color
        self.symbol = symbol
        self.category = category
    }

    private var ink: Color { color ?? tone.color }
    private var isNeutral: Bool { category || (color == nil && tone == .neutral) }

    package var body: some View {
        HStack(spacing: 3) {
            if let symbol {
                Image(systemName: symbol)
                    .imageScale(.small)
                    .foregroundStyle(ink)
                    .accessibilityHidden(true)
            }
            Text(text)
        }
        .font(.caption.weight(.medium))
        .foregroundStyle(
            isNeutral
                ? FieldGuideTokens.graphite
                : ink.mix(with: FieldGuideTokens.graphite, by: 0.35, in: .device)
        )
        .padding(.horizontal, FieldGuideTokens.Space.sm - 2)
        .padding(.vertical, 2)
        .background(
            RoundedRectangle(cornerRadius: FieldGuideTokens.radiusChip)
                .fill(ink.opacity(category ? 0.12 : (isNeutral ? 0.06 : 0.08)))
        )
        .overlay(
            RoundedRectangle(cornerRadius: FieldGuideTokens.radiusChip)
                .strokeBorder(
                    ink.opacity(isNeutral ? 0.35 : 0.5),
                    lineWidth: FieldGuideTokens.hairlineWidth
                )
        )
        .fixedSize(horizontal: false, vertical: true)
    }
}

package extension StatusChip {
    /// A declared option's chip, or nil when its color has no adaptive asset.
    init?(text: String, option: LabeledOption) {
        guard let color = FieldGuideTokens.optionColor(option.color) else { return nil }
        self.init(
            text: text, color: color, symbol: option.glyph?.sfSymbol,
            category: option.role == "category")
    }
}
