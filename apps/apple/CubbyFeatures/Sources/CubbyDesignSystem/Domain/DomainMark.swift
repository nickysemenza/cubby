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

/// Compact bottom-right entity-type corner badge layered over a record's photo, logo, emoji,
/// member avatar, or distinct option glyph in mixed-entity lists. Mirrors web's
/// `EntityIdentityMark(entityBadge: true)`.
package struct EntityCornerBadge: View {
    package let entity: EntityKey
    package let markSize: CGFloat

    @Environment(\.displayScale) private var displayScale

    package init(entity: EntityKey, markSize: CGFloat) {
        self.entity = entity
        self.markSize = markSize
    }

    package var body: some View {
        let badgeSize = Self.badgeSize(for: markSize)
        let iconSize = Self.iconSize(for: markSize)
        ZStack {
            // Outer surface collar cuts cleanly across underlying photos and logos in Light and Dark.
            Circle()
                .fill(CubbyTokens.surface)
                .frame(width: badgeSize + 2, height: badgeSize + 2)
            Circle()
                .fill(CubbyTokens.surface)
                .overlay(
                    Circle()
                        .strokeBorder(CubbyTokens.hairline, lineWidth: 1 / displayScale)
                )
                .frame(width: badgeSize, height: badgeSize)
            Image(entitySymbol(for: entity))
                .font(.system(size: iconSize))
                .foregroundStyle(entity.domain.color)
        }
        .frame(width: badgeSize, height: badgeSize)
        .accessibilityHidden(true)
    }

    package static func badgeSize(for markSize: CGFloat) -> CGFloat {
        markSize <= 18 ? 12 : markSize <= 28 ? 14 : 18
    }

    package static func iconSize(for markSize: CGFloat) -> CGFloat {
        markSize <= 18 ? 8 : markSize <= 28 ? 10 : 12
    }

    package static func offset(for markSize: CGFloat) -> CGFloat {
        markSize >= 24 ? 4 : 2
    }

    /// True when the leading mark shows record-specific imagery (cover, emoji, member avatar, or a
    /// symbol distinct from the entity's own glyph) rather than the bare entity icon.
    package static func shouldShow(
        entity: EntityKey,
        hasCover: Bool,
        imageFailed: Bool,
        hasEmoji: Bool,
        hasPeople: Bool,
        symbol: CubbyIcon? = nil
    ) -> Bool {
        let hasDistinctSymbol = symbol.map { $0 != entitySymbol(for: entity) && $0 != .emptySlot } ?? false
        let distinctFallback = hasEmoji || hasPeople || hasDistinctSymbol
        if hasCover && !hasEmoji {
            return !imageFailed || distinctFallback
        }
        return distinctFallback
    }
}

package extension View {
    /// Overlays an `EntityCornerBadge` at the bottom-trailing corner when `entity` is non-nil.
    @ViewBuilder
    func entityCornerBadge(_ entity: EntityKey?, markSize: CGFloat) -> some View {
        if let entity {
            let offset = EntityCornerBadge.offset(for: markSize)
            overlay(alignment: .bottomTrailing) {
                EntityCornerBadge(entity: entity, markSize: markSize)
                    .offset(x: offset, y: offset)
            }
        } else {
            self
        }
    }
}
