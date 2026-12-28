import CubbyKitCore
import SwiftUI

/// A folded product family's count capsule ("3 sizes") and disclosure chevron. Passive: the
/// parent control owns the tap area, the touch target and what VoiceOver says.
package struct ProductFamilyIndicator: View {
    package let label: String
    package let expanded: Bool

    package init(label: String, expanded: Bool) {
        self.label = label
        self.expanded = expanded
    }

    package var body: some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            Text(label)
                .font(.caption2.weight(.semibold).monospacedDigit())
                .foregroundStyle(CubbyTokens.interaction)
                .padding(.horizontal, CubbyTokens.Space.sm)
                .padding(.vertical, CubbyTokens.Space.xs)
                .background(Capsule().fill(CubbyTokens.positiveSurface))
                .overlay(
                    Capsule().strokeBorder(
                        CubbyTokens.interaction.opacity(0.25),
                        lineWidth: CubbyTokens.hairlineWidth
                    )
                )
            Image(expanded ? .chevronDown : .chevronRight)
                .font(.caption.weight(.semibold))
                .foregroundStyle(
                    expanded ? CubbyTokens.interaction : CubbyTokens.graphiteSecondary
                )
                .frame(width: 24)
                .accessibilityHidden(true)
        }
    }
}
