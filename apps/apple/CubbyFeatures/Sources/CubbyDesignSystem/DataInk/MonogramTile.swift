import CubbyKitCore
import SwiftUI

/// A record's identity tile when it has no photo: up to two letters of its title in the app
/// font on its domain's flat surface (domain = place), or on a neutral fill without one. Rows
/// prefer a `MediaCover` when an image or emoji exists and fall back to this tile.
package struct MonogramTile: View {
    package let title: String
    package let domain: AppDomain?
    package var size: CGFloat = 32

    package init(title: String, domain: AppDomain? = nil, size: CGFloat = 32) {
        self.title = title
        self.domain = domain
        self.size = size
    }

    @ScaledMetric(relativeTo: .caption) private var textScale: CGFloat = 1

    package var body: some View {
        let shape = RoundedRectangle(
            cornerRadius: min(CubbyTokens.Radius.control, size * 0.28), style: .continuous)
        Text(Self.letters(title))
            .font(.system(size: min(size * 0.4 * textScale, size * 0.55), weight: .semibold))
            .foregroundStyle(domain?.color ?? CubbyTokens.foregroundSecondary)
            .frame(width: size, height: size)
            .background(domain?.surface ?? CubbyTokens.well, in: shape)
            .overlay(
                shape.strokeBorder(
                    domain?.color.opacity(0.2) ?? CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
            )
            .accessibilityHidden(true)
    }

    /// First letter or digit of up to two words, as web: "Olive oil" → "OO", "Job #3" → "J3".
    package static func letters(_ title: String) -> String {
        let words = title.split(whereSeparator: { $0.isWhitespace || $0 == "-" })
            .compactMap { word in word.first { $0.isLetter || $0.isNumber } }
        let letters = words.prefix(2).map(String.init).joined()
        return letters.isEmpty ? "·" : letters.uppercased()
    }
}
