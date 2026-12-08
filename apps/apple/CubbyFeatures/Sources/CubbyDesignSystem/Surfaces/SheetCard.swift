import SwiftUI

/// The Sheet step of the flat paper-and-hairline surfaces (Canvas, Tray, Sheet, Well): a white
/// (Warm Dark `#23211E`) card with a 1pt hairline, for content that does not fit a List or Form.
/// Sheets sit directly on the canvas with an 8pt continuous radius; group them under a plain title
/// rather than wrapping them in a Tray. Inside a sidebar or inspector tray they take a concentric
/// radius instead.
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

/// One step of the flat surface ladder: Tray (10pt, sidebar/edge only), Sheet (8pt, hairline) and
/// Well (6pt, recessed fill without a stroke).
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
        modifier(SunroomSurfaceModifier(step: step, fill: step.fill))
    }

    /// The surface ladder step with a custom fill, such as a translucent tray over glass.
    func sunroomSurface(_ step: SunroomSurface, fill: some ShapeStyle) -> some View {
        modifier(SunroomSurfaceModifier(step: step, fill: fill))
    }
}

extension EnvironmentValues {
    /// True inside a surface that publishes its corners as the container shape (a tray), so a
    /// nested sheet or well derives its radius from the container instead of a fixed token.
    @Entry var insideSunroomContainer = false
}

/// A tray publishes its rounded rectangle as the container shape. A sheet or well inside one draws
/// a `ConcentricRectangle`: its corners follow the tray's radius minus the inset, never below the
/// step's floor, so a sheet inset inside a tray never bulges past the tray's curve. Outside a tray every step keeps its token radius.
private struct SunroomSurfaceModifier<Fill: ShapeStyle>: ViewModifier {
    let step: SunroomSurface
    let fill: Fill
    @Environment(\.insideSunroomContainer) private var insideContainer

    func body(content: Content) -> some View {
        if step != .tray, insideContainer {
            let floor = step == .sheet ? CubbyTokens.Radius.well : CubbyTokens.Radius.chip
            let shape = ConcentricRectangle(corners: .concentric(minimum: .fixed(floor)), isUniform: true)
            content
                .background(fill, in: shape)
                .overlay {
                    if step != .well {
                        // Half a hairline in, so the stroke sits inside the edge like `strokeBorder`.
                        shape.stroke(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                            .padding(CubbyTokens.hairlineWidth / 2)
                    }
                }
        } else {
            let shape = RoundedRectangle(cornerRadius: step.radius, style: .continuous)
            let surface =
                content
                .background(fill, in: shape)
                .overlay(
                    shape.strokeBorder(
                        step == .well ? Color.clear : CubbyTokens.hairline,
                        lineWidth: CubbyTokens.hairlineWidth)
                )
            if step == .tray {
                surface
                    .containerShape(shape)
                    .environment(\.insideSunroomContainer, true)
            } else {
                surface
            }
        }
    }
}

package extension View {
    /// A List row drawn as a Sheet on the canvas: the grouped List's rows become the white (Warm
    /// Dark `#23211E`) sheet step instead of the system grouped fill.
    func sunroomRow() -> some View {
        listRowBackground(CubbyTokens.surface)
    }

    /// A grouped iOS List on the Sunroom canvas: the system grouped ground (pure black in dark
    /// mode) gives way to the warm canvas, and rows read as sheets through `sunroomRow()`. The Mac
    /// keeps its native list surface.
    func sunroomListCanvas() -> some View {
        #if os(iOS)
            scrollContentBackground(.hidden).background(CubbyTokens.canvas)
        #else
            self
        #endif
    }

    /// `sunroomRow()` on iOS only, for lists whose Mac rows keep the native surface.
    func sunroomRowOnPhone() -> some View {
        #if os(iOS)
            sunroomRow()
        #else
            self
        #endif
    }
}
