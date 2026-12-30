import CubbyAPI
import SwiftUI

#if os(iOS)
    import UIKit
#endif

/// The shades of one color, already resolved by the server. One shade fills the swatch, two split
/// it in halves, an unknown shade is a dashed outline and three or more colors draw nothing.
/// Decorative: the color's name always sits beside it, so VoiceOver skips the swatch.
package struct ColorSwatch: View {
    package enum Size {
        /// A dot beside caption text: pills, filter chips and rows whose photo shows the color.
        case small
        /// A tile in tables and records.
        case medium
        /// The shade being edited.
        case large

        fileprivate var side: CGFloat {
            switch self {
            case .small: 12
            case .medium: 22
            case .large: 40
            }
        }

        fileprivate var cornerRadius: CGFloat {
            switch self {
            case .small: .infinity
            case .medium: CubbyTokens.Radius.chip
            case .large: CubbyTokens.Radius.control
            }
        }
    }

    private let drawsNothing: Bool
    private let shades: [Color]
    private let cornerRadius: CGFloat
    @ScaledMetric private var side: CGFloat

    package init(_ color: ProductColorFact, size: Size = .medium) {
        self.init(hexes: color.hexes, isMany: color.pattern == .many, size: size)
    }

    /// Shades that are not a finished fact yet, such as a family's standard shade or a draft.
    package init(hexes: [ProductSwatchHex], size: Size = .medium) {
        self.init(hexes: hexes, isMany: false, size: size)
    }

    private init(hexes: [ProductSwatchHex], isMany: Bool, size: Size) {
        drawsNothing = isMany
        shades = hexes.prefix(2).compactMap(Color.init(swatchHex:))
        cornerRadius = size.cornerRadius
        _side = ScaledMetric(wrappedValue: size.side, relativeTo: .body)
    }

    package var body: some View {
        if !drawsNothing {
            let shape = RoundedRectangle(
                cornerRadius: min(cornerRadius, side / 2), style: .circular)
            HStack(spacing: 0) {
                if let first = shades.first { first }
                if shades.count > 1 { shades[1] }
            }
            .frame(width: side, height: side)
            .clipShape(shape)
            .overlay {
                shape.strokeBorder(
                    shades.isEmpty ? CubbyTokens.inputBorder : CubbyTokens.hairlineStrong,
                    style: StrokeStyle(
                        lineWidth: CubbyTokens.hairlineWidth, dash: shades.isEmpty ? [3, 2] : []))
            }
            .accessibilityHidden(true)
        }
    }
}

/// A swatch and the color's own name, as tables and records show it. A color without a name reads
/// its families.
package struct ColorLabel: View {
    private let color: ProductColorFact
    private let size: ColorSwatch.Size

    package init(_ color: ProductColorFact, size: ColorSwatch.Size = .medium) {
        self.color = color
        self.size = size
    }

    package var body: some View {
        HStack(spacing: size == .small ? CubbyTokens.Space.xs : CubbyTokens.Space.sm) {
            ColorSwatch(color, size: size)
            Text(color.displayName ?? "Not known")
        }
        .accessibilityElement(children: .combine)
    }
}

package extension ProductColorFact {
    /// The maker's own name exactly as stored, else its families, else nil.
    var displayName: String? {
        if let name, !name.isEmpty { return name }
        return families.isEmpty ? nil : families.map(\.rawValue).joined(separator: ", ")
    }
}

#if os(iOS)
    package extension Image {
        /// A small swatch for a menu row. Menus draw images and text, never other views.
        init(menuSwatch hex: ProductSwatchHex) {
            let side = 18.0
            let format = UIGraphicsImageRendererFormat.preferred()
            let bounds = CGRect(x: 0, y: 0, width: side, height: side)
            let image = UIGraphicsImageRenderer(bounds: bounds, format: format).image { _ in
                let dot = UIBezierPath(ovalIn: bounds.insetBy(dx: 1, dy: 1))
                UIColor(Color(swatchHex: hex) ?? .clear).setFill()
                dot.fill()
                // One gray edge keeps white and black shades visible in both appearances.
                UIColor.systemGray.setStroke()
                dot.lineWidth = 1
                dot.stroke()
            }
            self.init(uiImage: image.withRenderingMode(.alwaysOriginal))
        }
    }
#endif

package extension Color {
    /// A stored `#RRGGBB` shade.
    init?(swatchHex: ProductSwatchHex) {
        guard swatchHex.count == 7, swatchHex.first == "#",
            let rgb = UInt32(swatchHex.dropFirst(), radix: 16)
        else { return nil }
        self.init(hex: rgb)  // token-ok: a product's own shade is data, not theme
    }

    /// This color as the `#RRGGBB` a shade is stored in. A picked color outside sRGB is clamped.
    func swatchHex(in environment: EnvironmentValues) -> ProductSwatchHex {
        let resolved = resolve(in: environment)
        let channels = [resolved.red, resolved.green, resolved.blue].map {
            Int((min(max($0, 0), 1) * 255).rounded())
        }
        return "#" + channels.map { String(format: "%02X", $0) }.joined()
    }
}
