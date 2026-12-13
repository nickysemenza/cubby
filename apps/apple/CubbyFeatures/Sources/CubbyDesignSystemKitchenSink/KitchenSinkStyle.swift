import CubbyDesignSystem
import SwiftUI

extension EnvironmentValues {
    var kitchenSinkStyle: KitchenSinkStyle {
        KitchenSinkStyle(colorScheme: colorScheme)
    }
}

/// Orchard greens and Ink density for the gallery chrome and task preview.
struct KitchenSinkStyle {
    let colorScheme: ColorScheme

    var canvas: Color { color(light: 0xFBFCF8, dark: 0x151A16) }
    var tray: Color { color(light: 0xF4F6EE, dark: 0x202721) }
    var sheet: Color { color(light: 0xFFFFFF, dark: 0x202721) }
    var well: Color { color(light: 0xEAF3E7, dark: 0x29372B) }
    var ink: Color { color(light: 0x1C241E, dark: 0xEDF3EB) }
    var secondaryInk: Color { color(light: 0x4D5B50, dark: 0xB4BFB2) }
    var accent: Color { color(light: 0x22633D, dark: 0xA4D9AB) }
    var onAccent: Color { color(light: 0xFFFFFF, dark: 0x151A16) }
    var hairline: Color { color(light: 0xDAE2D5, dark: 0x39443A) }
    var inputBorder: Color { color(light: 0x7C8B7F, dark: 0x78887A) }

    static let cardGap: CGFloat = 9

    var controlHeight: CGFloat {
        #if os(macOS)
            30
        #else
            CubbyTokens.touchTarget
        #endif
    }

    var taskRowHeight: CGFloat {
        #if os(macOS)
            34
        #else
            CubbyTokens.touchTarget
        #endif
    }

    private func color(light: UInt32, dark: UInt32) -> Color {
        Color(hex: colorScheme == .dark ? dark : light)
    }
}

extension View {
    func kitchenSinkSheet(_ style: KitchenSinkStyle) -> some View {
        let shape = RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet)
        return background(style.sheet, in: shape)
            .overlay {
                shape.strokeBorder(style.hairline, lineWidth: CubbyTokens.hairlineWidth)
                    .allowsHitTesting(false)
            }
    }
}
