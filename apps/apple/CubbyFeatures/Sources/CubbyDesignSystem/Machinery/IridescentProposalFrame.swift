import SwiftUI

/// Proposal frame: a quiet 1pt `proposalBorder` hairline on `proposalSurface`, with an optional
/// `"Suggested"` pill when the unconfirmed status is otherwise ambiguous.
///
/// Reserved exclusively for unconfirmed AI/machinery proposals — never for ordinary cards,
/// selected rows, or saved AI reviews. Once confirmed or dismissed, `active: false` draws a
/// plain sheet.
package struct IridescentProposalFrame<Content: View>: View {
    package let active: Bool
    package let showLabel: Bool
    package let label: String
    package let cornerRadius: CGFloat
    @ViewBuilder private let content: Content

    package init(
        active: Bool = true,
        showLabel: Bool = false,
        label: String = "Suggested",
        cornerRadius: CGFloat = CubbyTokens.Radius.sheet,
        @ViewBuilder content: () -> Content
    ) {
        self.active = active
        self.showLabel = showLabel
        self.label = label
        self.cornerRadius = cornerRadius
        self.content = content()
    }

    package var body: some View {
        content
            .iridescentProposal(
                active,
                showLabel: showLabel,
                label: label,
                cornerRadius: cornerRadius
            )
    }
}

private struct IridescentProposalModifier: ViewModifier {
    let active: Bool
    let showLabel: Bool
    let label: String
    let cornerRadius: CGFloat

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        Group {
            if active && showLabel {
                VStack(alignment: .leading, spacing: 0) {
                    Text(label)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .padding(.horizontal, CubbyTokens.Space.sm)
                        .padding(.vertical, CubbyTokens.Space.xs / 2)
                        .background(Capsule().fill(CubbyTokens.positiveSurface.opacity(0.7)))
                        .overlay(
                            Capsule().strokeBorder(
                                CubbyTokens.proposalBorder,
                                lineWidth: CubbyTokens.hairlineWidth)
                        )
                        .padding(.top, CubbyTokens.Space.sm)
                        .padding(.horizontal, CubbyTokens.Space.md)
                    content
                }
            } else {
                content
            }
        }
        .background(active ? CubbyTokens.proposalSurface : CubbyTokens.surface, in: shape)
        .overlay(
            shape.strokeBorder(
                active ? CubbyTokens.proposalBorder : CubbyTokens.hairline,
                lineWidth: CubbyTokens.hairlineWidth)
        )
    }
}

package extension View {
    /// Frames an unconfirmed AI/machinery proposal with the quiet `proposalSurface` fill and
    /// `1pt` `proposalBorder` hairline. Pass `showLabel: true` when the content does not already
    /// spell out that it is a suggestion.
    func iridescentProposal(
        _ active: Bool = true,
        showLabel: Bool = false,
        label: String = "Suggested",
        cornerRadius: CGFloat = CubbyTokens.Radius.sheet
    ) -> some View {
        modifier(
            IridescentProposalModifier(
                active: active,
                showLabel: showLabel,
                label: label,
                cornerRadius: cornerRadius
            )
        )
    }
}
