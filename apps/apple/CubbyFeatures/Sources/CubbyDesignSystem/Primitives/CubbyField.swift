import SwiftUI

package extension View {
    /// Orchard input chrome for a free-standing text field or search field outside a `Form`: a
    /// sheet fill inside an 8pt control edge, at least `CubbyTokens.controlHeight` tall (28pt on
    /// Mac, 44pt on iOS). The edge is `inputBorder` at rest, `inputBorderHover` under a Mac
    /// pointer, and a 2pt Orchard-green ring while `isFocused`; `isInvalid` turns it destructive.
    /// Apply it to the field itself or to an `HStack` holding the field with its leading glyph and
    /// trailing clear button. Editors and settings inside a native `Form` keep system fields.
    ///
    /// The caller owns focus: `TextField(...).focused($isFocused).cubbyField(isFocused: isFocused)`.
    func cubbyField(isFocused: Bool = false, isInvalid: Bool = false) -> some View {
        modifier(CubbyFieldChrome(isFocused: isFocused, isInvalid: isInvalid))
    }
}

private struct CubbyFieldChrome: ViewModifier {
    let isFocused: Bool
    let isInvalid: Bool
    @State private var isHovering = false

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
        content
            .textFieldStyle(.plain)
            .font(.subheadline)
            .foregroundStyle(CubbyTokens.foreground)
            .padding(.horizontal, CubbyTokens.Space.sm)
            .frame(minHeight: CubbyTokens.controlHeight)
            .contentShape(shape)
            .background(CubbyTokens.surface, in: shape)
            .overlay {
                shape
                    .strokeBorder(
                        edge, lineWidth: ringed ? CubbyTokens.focusRingWidth : CubbyTokens.hairlineWidth
                    )
                    .allowsHitTesting(false)
            }
            #if os(macOS)
                .onHover { isHovering = $0 }
            #endif
    }

    private var ringed: Bool { isFocused || isInvalid }

    private var edge: Color {
        if isInvalid { return CubbyTokens.destructive }
        if isFocused { return CubbyTokens.cta }
        return isHovering ? CubbyTokens.inputBorderHover : CubbyTokens.inputBorder
    }
}
