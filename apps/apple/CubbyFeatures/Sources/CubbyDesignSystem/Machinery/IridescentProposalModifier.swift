import SwiftUI

/// The iridescent hairline: an `AngularGradient` border drawn from
/// `CubbyMetrics.iridescentProposalStops`. It is reserved **exclusively** for unconfirmed AI or
/// machinery proposals and disappears the moment a member confirms or dismisses one. Never use it
/// for decoration, selection, or ordinary state. The border slowly turns unless Reduce Motion is
/// on; VoiceOver hears "Proposal" instead of a colour.
package struct IridescentProposalModifier: ViewModifier {
    package let isActive: Bool
    package var cornerRadius: CGFloat = CubbyTokens.Radius.sheet
    package var lineWidth: CGFloat = 1.5

    package init(isActive: Bool, cornerRadius: CGFloat = CubbyTokens.Radius.sheet, lineWidth: CGFloat = 1.5) {
        self.isActive = isActive
        self.cornerRadius = cornerRadius
        self.lineWidth = lineWidth
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    package func body(content: Content) -> some View {
        content
            .overlay {
                if isActive {
                    TimelineView(.animation(minimumInterval: 1 / 30, paused: reduceMotion)) { context in
                        let turn =
                            reduceMotion
                            ? 0
                            : context.date.timeIntervalSinceReferenceDate
                                .truncatingRemainder(dividingBy: 8) / 8 * 360
                        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                            .strokeBorder(
                                AngularGradient(
                                    colors: CubbyMetrics.iridescentProposalStops,
                                    center: .center,
                                    angle: .degrees(turn)),
                                lineWidth: lineWidth)
                    }
                    .allowsHitTesting(false)
                    .transition(.opacity)
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityHint(isActive ? Text("Proposal awaiting your confirmation") : Text(""))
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
