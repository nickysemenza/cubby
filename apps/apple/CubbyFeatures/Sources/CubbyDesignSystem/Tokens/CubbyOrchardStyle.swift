import SwiftUI

/// The Orchard palette and Ink density resolved for one colour scheme.
///
/// Every colour is a `CubbyTokens` role (the generated Orchard assets from
/// `packages/design-tokens/tokens.json`), resolved for `colorScheme`, so a view can paint a fixed
/// Light or Warm Dark pane whatever the surrounding appearance (the Kitchen Sink side-by-side, a
/// preview, a forced-appearance capture). Inside ordinary app content prefer the dynamic
/// `CubbyTokens` roles, or `@Environment(\.cubbyOrchardStyle)`, which follows the view's own
/// appearance.
///
/// Geometry is the shared density: on Mac web's desktop Ink metrics (30pt controls and inputs,
/// 34pt rows), on iOS the 44pt touch target.
package struct CubbyOrchardStyle: Equatable {
    package let colorScheme: ColorScheme

    /// The palette for `colorScheme`, independent of the drawing view's appearance.
    package init(colorScheme: ColorScheme) {
        self.colorScheme = colorScheme
    }

    // MARK: Surfaces.

    /// The window and screen ground.
    package var canvas: Color { resolved(CubbyTokens.canvas) }
    /// A sidebar, toolbar band or edge region.
    package var tray: Color { resolved(CubbyTokens.tray) }
    /// A flat card or input fill on the canvas (`SheetCard`, `sunroomSurface(.sheet)`).
    package var sheet: Color { resolved(CubbyTokens.surface) }
    /// A recessed fill inside a sheet.
    package var well: Color { resolved(CubbyTokens.well) }
    package var hairline: Color { resolved(CubbyTokens.hairline) }
    package var hairlineStrong: Color { resolved(CubbyTokens.hairlineStrong) }
    /// The resting 1pt edge of a text field or other input.
    package var inputBorder: Color { resolved(CubbyTokens.inputBorder) }
    /// The input edge under a hovering pointer.
    package var inputBorderHover: Color { resolved(CubbyTokens.inputBorderHover) }
    /// The fill behind a focused or highlighted menu or picker row.
    package var menuFocus: Color { resolved(CubbyTokens.menuFocus) }

    // MARK: Ink.

    package var ink: Color { resolved(CubbyTokens.foreground) }
    package var secondaryInk: Color { resolved(CubbyTokens.foregroundSecondary) }
    /// Muted metadata and captions.
    package var mutedInk: Color { resolved(CubbyTokens.graphiteSecondary) }

    // MARK: Interaction.

    /// Orchard green: primary fills, focus rings, selection and done marks.
    package var accent: Color { resolved(CubbyTokens.cta) }
    /// Text and glyphs on an `accent` fill.
    package var onAccent: Color { resolved(CubbyTokens.onAccent) }
    /// Links and inline interaction.
    package var interaction: Color { resolved(CubbyTokens.interaction) }

    // MARK: Density.

    /// The gap between stacked cards and between a card's title block and body.
    package static let cardGap: CGFloat = CubbyTokens.Space.sm

    /// Minimum control and input height: 30pt on Mac, 44pt on iOS.
    package var controlHeight: CGFloat { CubbyTokens.controlHeight }
    /// Minimum list or checklist row height: 34pt on Mac, 44pt on iOS.
    package var rowHeight: CGFloat { CubbyTokens.rowHeight }
    /// The Kitchen Sink task preview's row height, the same shared row height.
    package var taskRowHeight: CGFloat { rowHeight }

    /// Resolves a dynamic asset for this scheme. The generated assets carry Light and Warm Dark
    /// variants only (no increased-contrast variant), so the scheme alone selects the value.
    private func resolved(_ color: Color) -> Color {
        var environment = EnvironmentValues()
        environment.colorScheme = colorScheme
        return Color(color.resolve(in: environment))
    }
}

extension EnvironmentValues {
    /// The Orchard palette for this environment's appearance.
    package var cubbyOrchardStyle: CubbyOrchardStyle {
        CubbyOrchardStyle(colorScheme: colorScheme)
    }
}
