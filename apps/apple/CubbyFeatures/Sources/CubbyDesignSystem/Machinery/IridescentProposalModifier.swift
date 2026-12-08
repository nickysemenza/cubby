import SwiftUI

/// The iridescent hairline: an `AngularGradient` border drawn from
/// `CubbyMetrics.iridescentProposalStops`. It is reserved **exclusively** for unconfirmed AI or
/// machinery proposals and disappears the moment a member confirms or dismisses one. Never use it
/// for decoration, selection, or ordinary state. The border slowly turns unless Reduce Motion is
/// on; VoiceOver hears "Unconfirmed proposal" on each element inside instead of a colour.
package struct IridescentProposalModifier: ViewModifier {
    package let isActive: Bool
    package var cornerRadius: CGFloat = CubbyTokens.Radius.sheet
    package var lineWidth: CGFloat = 1.5

    package init(isActive: Bool, cornerRadius: CGFloat = CubbyTokens.Radius.sheet, lineWidth: CGFloat = 1.5) {
        self.isActive = isActive
        self.cornerRadius = cornerRadius
        self.lineWidth = lineWidth
    }

    private static let statusKey = AccessibilityCustomContentKey(Text("Status"), id: "cubby.proposal.status")

    package func body(content: Content) -> some View {
        content
            .overlay {
                if isActive {
                    IridescentBorder(cornerRadius: cornerRadius, lineWidth: lineWidth)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                        .transition(.opacity)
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

/// The turning border. It rotates an oversized gradient under a stroke mask with one repeating
/// linear animation, so Core Animation turns it and the view's body never re-runs per frame.
private struct IridescentBorder: View {
    let cornerRadius: CGFloat
    let lineWidth: CGFloat

    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
    @Environment(\.previewReduceMotion) private var previewReduceMotion
    @State private var turn: Double = 0

    private var reduceMotion: Bool { systemReduceMotion || previewReduceMotion }

    var body: some View {
        GeometryReader { proxy in
            // The diagonal covers the frame at every angle of rotation.
            let side = hypot(proxy.size.width, proxy.size.height)
            AngularGradient(colors: CubbyMetrics.iridescentProposalStops, center: .center)
                .frame(width: side, height: side)
                .rotationEffect(.degrees(turn))
                .position(x: proxy.size.width / 2, y: proxy.size.height / 2)
        }
        .mask {
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                .strokeBorder(lineWidth: lineWidth)
        }
        .onChange(of: reduceMotion, initial: true) { _, reduce in
            if reduce {
                withTransaction(Transaction(animation: nil)) { turn = 0 }
            } else {
                withAnimation(.linear(duration: 8).repeatForever(autoreverses: false)) { turn = 360 }
            }
        }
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
