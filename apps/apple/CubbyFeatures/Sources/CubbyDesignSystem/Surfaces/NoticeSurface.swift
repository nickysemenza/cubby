import SwiftUI

extension View {
    /// The tinted card behind a notice: a condition's fill with a hairline in its ink.
    package func noticeSurface(ink: Color, fill: Color) -> some View {
        padding(CubbyTokens.Space.md)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                    .fill(fill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                    .strokeBorder(ink.opacity(0.28), lineWidth: CubbyTokens.hairlineWidth)
            )
    }
}
