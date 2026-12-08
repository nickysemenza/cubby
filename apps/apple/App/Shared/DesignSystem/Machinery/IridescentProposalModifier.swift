import SwiftUI

/// The iridescent hairline: an `AngularGradient` border drawn from
/// `CubbyMetrics.iridescentProposalStops`. It is reserved **exclusively** for unconfirmed AI or
/// machinery proposals and disappears the moment a member confirms or dismisses one. Never use it
/// for decoration, selection, or ordinary state. The border slowly turns unless Reduce Motion is
/// on; VoiceOver hears "Proposal" instead of a colour.
struct IridescentProposalModifier: ViewModifier {
    let isActive: Bool
    var cornerRadius: CGFloat = CubbyTokens.Radius.sheet
    var lineWidth: CGFloat = 1.5

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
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

extension View {
    /// Marks this view as an unconfirmed AI or machinery proposal. Pass `false` once confirmed
    /// or dismissed so the border disappears.
    func iridescentProposal(
        _ isUnconfirmed: Bool = true, cornerRadius: CGFloat = CubbyTokens.Radius.sheet
    ) -> some View {
        modifier(IridescentProposalModifier(isActive: isUnconfirmed, cornerRadius: cornerRadius))
    }
}
