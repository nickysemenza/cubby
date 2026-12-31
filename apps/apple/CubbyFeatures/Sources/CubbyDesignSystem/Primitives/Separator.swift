import SwiftUI

/// The one hairline, as web's `Separator`: between rows in a zero-padding `SheetCard`, between two
/// Summary blocks (`strong` draws the 2pt ink rule), or upright between two figures on one line.
package struct Separator: View {
    private let axis: Axis
    private let inset: CGFloat
    private let strong: Bool

    /// - Parameters:
    ///   - inset: leading space on a horizontal rule, so it starts at the row's text.
    ///   - strong: the 2pt ink rule that opens a section.
    package init(_ axis: Axis = .horizontal, inset: CGFloat = 0, strong: Bool = false) {
        self.axis = axis
        self.inset = inset
        self.strong = strong
    }

    package var body: some View {
        let thickness = strong ? 2 : CubbyTokens.hairlineWidth
        Rectangle()
            .fill(strong ? CubbyTokens.foreground : CubbyTokens.hairline)
            .frame(
                width: axis == .vertical ? thickness : nil,
                height: axis == .horizontal ? thickness : nil
            )
            .frame(maxHeight: axis == .vertical ? .infinity : nil)
            .padding(.leading, axis == .horizontal ? inset : 0)
            .accessibilityHidden(true)
    }
}
