import SwiftUI

/// The proposal hairline: a quiet, static `1pt` `proposalBorder` edge over a subtle
/// `proposalSurface` tint. It is reserved **exclusively** for unconfirmed AI or machinery proposals
/// and disappears the moment a member confirms or dismisses one. Never use it for decoration,
/// selection, or ordinary state. It never animates and carries no rainbow or sparkle; the visible
/// cue is the border plus the caller's plain "Suggested" label, and VoiceOver hears "Unconfirmed
/// proposal" on each element inside instead of a colour.
///
/// The tint sits behind the content, so it shows through transparent rows; a caller that draws
/// its own opaque sheet passes `CubbyTokens.proposalSurface` as that sheet's fill instead.
package struct IridescentProposalModifier: ViewModifier {
    package let isActive: Bool
    package var cornerRadius: CGFloat = CubbyTokens.Radius.sheet
    package var lineWidth: CGFloat = CubbyTokens.hairlineWidth

    package init(
        isActive: Bool,
        cornerRadius: CGFloat = CubbyTokens.Radius.sheet,
        lineWidth: CGFloat = CubbyTokens.hairlineWidth
    ) {
        self.isActive = isActive
        self.cornerRadius = cornerRadius
        self.lineWidth = lineWidth
    }

    private static let statusKey = AccessibilityCustomContentKey(Text("Status"), id: "cubby.proposal.status")

    package func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        content
            .background {
                if isActive {
                    shape.fill(CubbyTokens.proposalSurface)
                        .accessibilityHidden(true)
                }
            }
            .overlay {
                if isActive {
                    shape.strokeBorder(CubbyTokens.proposalBorder, lineWidth: lineWidth)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
            // Attached to the elements inside rather than wrapping them in a container, so a
            // proposal's controls stay individually focusable and each one speaks the state. The
            // `isEnabled:` forms leave an inactive view's own hints untouched.
            // A nil value adds nothing, and the key is this modifier's own.
            .accessibilityCustomContent(
                Self.statusKey, isActive ? Text("Unconfirmed proposal") : nil, importance: .high
            )
            .accessibilityHint(Text("Proposal awaiting your confirmation"), isEnabled: isActive)
    }
}

package extension View {
    /// Marks this view as an unconfirmed AI or machinery proposal. Pass `false` once confirmed
    /// or dismissed so the border disappears.
    func iridescentProposal(
        _ isUnconfirmed: Bool = true, cornerRadius: CGFloat = CubbyTokens.Radius.sheet
    ) -> some View {
        modifier(IridescentProposalModifier(isActive: isUnconfirmed, cornerRadius: cornerRadius))
    }
}
