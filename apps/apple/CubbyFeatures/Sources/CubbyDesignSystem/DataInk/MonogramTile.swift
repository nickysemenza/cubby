import CubbyKitCore
import SwiftUI

/// A record's identity tile when it has no photo: up to two letters of its title on a
/// domain-hued gradient (domain = place), rounded to the control radius. Rows prefer a `MediaCover`
/// when an image or emoji exists and fall back to this tile.
package struct MonogramTile: View {
    package let title: String
    package let domain: AppDomain
    package var size: CGFloat = 32

    package init(title: String, domain: AppDomain, size: CGFloat = 32) {
        self.title = title
        self.domain = domain
        self.size = size
    }

    @ScaledMetric(relativeTo: .caption) private var textScale: CGFloat = 1

    package var body: some View {
        let shape = RoundedRectangle(
            cornerRadius: min(CubbyTokens.Radius.control, size * 0.28), style: .continuous)
        Text(Self.letters(title))
            .font(
                .system(size: min(size * 0.4 * textScale, size * 0.55), weight: .semibold, design: .rounded)
            )
            .foregroundStyle(domain.color)
            .frame(width: size, height: size)
            .background(
                LinearGradient(
                    colors: [domain.surface, domain.color.opacity(0.22)],
                    startPoint: .topLeading, endPoint: .bottomTrailing),
                in: shape
            )
            .overlay(shape.strokeBorder(domain.color.opacity(0.25), lineWidth: CubbyTokens.hairlineWidth))
            .accessibilityHidden(true)
    }

    /// The first letter of the first two words, uppercased: "Olive oil" → "OO".
    package static func letters(_ title: String) -> String {
        let words = title.split(whereSeparator: { $0.isWhitespace || $0 == "-" })
            .filter { $0.first?.isLetter == true || $0.first?.isNumber == true }
        let letters = words.prefix(2).compactMap(\.first).map(String.init).joined()
        return letters.isEmpty ? "·" : letters.uppercased()
    }
}
