import SwiftUI

/// A system group for workspaces whose content does not fit a List or Form.
struct Panel<Content: View>: View {
    private let padding: CGFloat
    private let spacing: CGFloat
    private let content: Content

    /// - Parameters:
    ///   - padding: internal padding; pass `0` when the panel holds full-bleed rows that own theirs.
    ///   - spacing: gap between stacked children.
    init(
        padding: CGFloat = FieldGuideTokens.Space.md,
        spacing: CGFloat = FieldGuideTokens.Space.md,
        @ViewBuilder content: () -> Content
    ) {
        self.padding = padding
        self.spacing = spacing
        self.content = content()
    }

    var body: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: spacing) { content }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(padding)
        }
    }
}

/// The hairline between two rows inside a zero-padding `Panel`.
struct PanelDivider: View {
    var inset: CGFloat = FieldGuideTokens.Space.md

    var body: some View {
        Divider().padding(.leading, inset)
    }
}

#Preview("Panel") {
    ScrollView {
        VStack(alignment: .leading, spacing: FieldGuideTokens.Space.lg) {
            Panel {
                Eyebrow("Session")
                Text("Signed in to cubby.nickysemenza.com")
                    .font(.fieldGuideBody)
            }
            Panel(padding: 0, spacing: 0) {
                Text("On hand").padding(FieldGuideTokens.Space.md)
                PanelDivider()
                Text("Shortcode").padding(FieldGuideTokens.Space.md)
            }
        }
        .padding(FieldGuideTokens.Space.lg)
    }
    .background(FieldGuideTokens.canvas)
}
