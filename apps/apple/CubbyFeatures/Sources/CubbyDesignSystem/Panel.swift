import SwiftUI

/// A system group for workspaces whose content does not fit a List or Form.
package struct Panel<Content: View>: View {
    private let padding: CGFloat
    private let spacing: CGFloat
    private let content: Content

    /// - Parameters:
    ///   - padding: internal padding; pass `0` when the panel holds full-bleed rows that own theirs.
    ///   - spacing: gap between stacked children.
    package init(
        padding: CGFloat = FieldGuideTokens.Space.md,
        spacing: CGFloat = FieldGuideTokens.Space.md,
        @ViewBuilder content: () -> Content
    ) {
        self.padding = padding
        self.spacing = spacing
        self.content = content()
    }

    package var body: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: spacing) { content }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(padding)
        }
    }
}

/// The hairline between two rows inside a zero-padding `Panel`.
package struct PanelDivider: View {
    package var inset: CGFloat = FieldGuideTokens.Space.md

    package init(inset: CGFloat = FieldGuideTokens.Space.md) {
        self.inset = inset
    }

    package var body: some View {
        Divider().padding(.leading, inset)
    }
}
