import SwiftUI

/// The Sheet step of the concentric ladder (Canvas → Tray → Sheet → Well): a white (Warm Dark
/// `#23211E`) card with a hairline and a 13pt radius, for content that does not fit a List or Form.
package struct SheetCard<Content: View>: View {
    private let padding: CGFloat
    private let spacing: CGFloat
    private let content: Content

    /// - Parameters:
    ///   - padding: internal padding; pass `0` when the card holds full-bleed rows that own theirs.
    ///   - spacing: gap between stacked children.
    package init(
        padding: CGFloat = CubbyTokens.Space.md,
        spacing: CGFloat = CubbyTokens.Space.md,
        @ViewBuilder content: () -> Content
    ) {
        self.padding = padding
        self.spacing = spacing
        self.content = content()
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: spacing) { content }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(padding)
            .sunroomSurface(.sheet)
    }
}

/// The hairline between two rows inside a zero-padding `SheetCard`.
package struct SheetCardDivider: View {
    package var inset: CGFloat = CubbyTokens.Space.md

    package init(inset: CGFloat = CubbyTokens.Space.md) {
        self.inset = inset
    }

    package var body: some View {
        Rectangle()
            .fill(CubbyTokens.hairline)
            .frame(height: CubbyTokens.hairlineWidth)
            .padding(.leading, inset)
            .accessibilityHidden(true)
    }
}

/// One step of the concentric surface ladder. Each step nests inside the previous one with a
/// smaller radius, so corners stay concentric.
package enum SunroomSurface {
    case tray, sheet, well

    package var fill: Color {
        switch self {
        case .tray: CubbyTokens.tray
        case .sheet: CubbyTokens.surface
        case .well: CubbyTokens.well
        }
    }

    package var radius: CGFloat {
        switch self {
        case .tray: CubbyTokens.Radius.tray
        case .sheet: CubbyTokens.Radius.sheet
        case .well: CubbyTokens.Radius.well
        }
    }
}

package extension View {
    /// Fills and outlines this view as one step of the surface ladder.
    func sunroomSurface(_ step: SunroomSurface) -> some View {
        let shape = RoundedRectangle(cornerRadius: step.radius, style: .continuous)
        return
            self
            .background(step.fill, in: shape)
            .overlay(
                shape.strokeBorder(
                    step == .well ? Color.clear : CubbyTokens.hairline,
                    lineWidth: CubbyTokens.hairlineWidth)
            )
    }
}

package extension View {
    /// A List row drawn as a Sheet on the canvas: the grouped List's rows become the white (Warm
    /// Dark `#23211E`) sheet step instead of the system grouped fill.
    func sunroomRow() -> some View {
        listRowBackground(CubbyTokens.surface)
    }
}
