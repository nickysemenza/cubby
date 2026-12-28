import CubbyKitCore
import SwiftUI

/// A record-context mark: neutral beside records. Wayfinding (the Library catalog, matching the
/// Mac sidebar) passes `hued` for the domain's glyph color, and section headers use `.chip`, the
/// small rounded square in the domain hue that web and the Mac sidebar draw.
package struct DomainMark: View {
    package enum Style {
        case dot
        case symbol
        /// A section header's domain chip: always hued.
        case chip
    }

    private let domain: AppDomain
    private let glyph: CubbyIcon?
    private let style: Style
    private let size: CGFloat
    private let hued: Bool
    /// The symbol grows with Dynamic Type from its declared point size; the dot stays a mark.
    @ScaledMetric(relativeTo: .body) private var symbolScale: CGFloat = 1

    package init(_ key: EntityKey, style: Style = .dot, size: CGFloat = 8, hued: Bool = false) {
        self.domain = key.domain
        self.glyph = entitySymbol(for: key)
        self.style = style
        self.size = size
        self.hued = hued
    }

    package init(_ domain: AppDomain, style: Style = .dot, size: CGFloat = 8, hued: Bool = false) {
        self.domain = domain
        self.glyph = domain.symbol
        self.style = style
        self.size = size
        self.hued = hued
    }

    package var body: some View {
        switch style {
        case .dot:
            Circle()
                .fill(hued ? AnyShapeStyle(domain.color) : AnyShapeStyle(.tertiary))
                .frame(width: size, height: size)
                .accessibilityHidden(true)
        case .symbol:
            Image(glyph ?? domain.symbol)
                .font(.system(size: size * symbolScale))
                .foregroundStyle(hued ? AnyShapeStyle(domain.color) : AnyShapeStyle(.secondary))
                .accessibilityHidden(true)
        case .chip:
            // token-ok: micro-geometry corner radius smaller than chip token
            RoundedRectangle(cornerRadius: 2, style: .continuous)
                .fill(domain.color)
                .frame(width: size, height: size)
                .accessibilityHidden(true)
        }
    }
}

/// The icon per entity key, used by Browse rows, `DomainMark`, and the list/detail empty states.
/// Read off the generated catalog (the registry name for the entity key).
package func entitySymbol(for key: EntityKey) -> CubbyIcon {
    EntityCatalog[key].icon
}
