import CubbyDesignSystem
import CubbyKit
import Foundation

/// An unsaved color change. By default it edits the color the product's brand shares across its
/// products, or the shared word when the product has no brand; it can also set one product apart.
nonisolated package struct ProductColorDraft: Equatable {
    package enum Scope: Hashable {
        /// The brand's color, or the shared word without a brand.
        case shared
        case product
    }

    package enum Change: Equatable {
        case shared(SetColorInput)
        case product(SetProductColorInput)
    }

    private struct Shade: Equatable {
        var family: ProductColorFamily?
        var secondaryFamily: ProductColorFamily?
        var hexes: [ProductSwatchHex] = []
    }

    package let saved: ProductColorOut
    package private(set) var scope: Scope
    private var shade: Shade

    package init(_ saved: ProductColorOut) {
        self.saved = saved
        let scope: Scope = saved.own != nil || saved.colorName == nil ? .product : .shared
        self.scope = scope
        shade = Self.savedShade(in: saved, scope: scope)
    }

    package var family: ProductColorFamily? { shade.family }
    package var secondaryFamily: ProductColorFamily? { shade.secondaryFamily }

    /// Without a color name there is nothing a brand's products could share.
    package var canShare: Bool { saved.colorName != nil }

    package var isDirty: Bool { shade != Self.savedShade(in: saved, scope: scope) }

    /// The shades the swatch and pickers show: the ones picked or stored, else each family's
    /// standard shade from the server.
    package var shownHexes: [ProductSwatchHex] {
        let families = [shade.family, shade.secondaryFamily].compactMap(\.self)
        return (0..<max(families.count, shade.hexes.count)).compactMap { index in
            if index < shade.hexes.count { return shade.hexes[index] }
            return inheritedHex(families[index], at: index)
        }
    }

    /// Each level keeps its own values, so switching starts from what that level has saved.
    package mutating func select(_ scope: Scope) {
        guard scope != self.scope, scope == .product || canShare else { return }
        self.scope = scope
        shade = Self.savedShade(in: saved, scope: scope)
    }

    package mutating func setFamily(_ family: ProductColorFamily?) {
        shade.family = family
    }

    package mutating func setSecondaryFamily(_ family: ProductColorFamily?) {
        shade.secondaryFamily = family
        if family == nil { shade.hexes = Array(shade.hexes.prefix(1)) }
    }

    /// Stores a picked shade. A second shade needs a first, which is then kept as it was shown.
    package mutating func setHex(_ hex: ProductSwatchHex, at index: Int) {
        var hexes = shade.hexes
        if hexes.count < index { hexes = Array(shownHexes.prefix(index)) }
        guard hexes.count >= index else { return }
        if index < hexes.count {
            hexes[index] = hex
        } else {
            hexes.append(hex)
        }
        shade.hexes = hexes
    }

    package var change: Change? {
        guard isDirty, let family = shade.family else { return nil }
        switch scope {
        case .shared:
            guard let name = saved.colorName else { return nil }
            return .shared(
                SetColorInput(
                    name: name, brandId: saved.brand?.id, family: family,
                    secondaryFamily: .value(shade.secondaryFamily), hexes: shade.hexes))
        case .product:
            return .product(
                SetProductColorInput(
                    productId: saved.productId,
                    own: .init(
                        family: family, secondaryFamily: shade.secondaryFamily, hexes: shade.hexes)))
        }
    }

    /// Returns the product to its brand's color.
    package var clearOwn: SetProductColorInput {
        SetProductColorInput(productId: saved.productId, own: nil)
    }

    private func inheritedHex(_ family: ProductColorFamily, at index: Int) -> ProductSwatchHex? {
        // The product already shows this family's shade at this level.
        let showsThisLevel = scope == .product || saved.own == nil
        if showsThisLevel, saved.color.families.indices.contains(index),
            saved.color.families[index] == family, saved.color.hexes.indices.contains(index)
        {
            return saved.color.hexes[index]
        }
        return saved.families.first { $0.family == family }?.hex
    }

    private static func savedShade(in saved: ProductColorOut, scope: Scope) -> Shade {
        let shownFamilies = saved.color.families
        switch scope {
        case .product:
            if let own = saved.own {
                return Shade(
                    family: own.family ?? shownFamilies.first,
                    secondaryFamily: own.secondaryFamily, hexes: own.hexes)
            }
        case .shared:
            if let record = saved.record {
                // A shared word standing in for the brand lends its family, not its shade.
                let isOwnRecord = record.brand?.id == saved.brand?.id
                return Shade(
                    family: record.family, secondaryFamily: record.secondaryFamily,
                    hexes: isOwnRecord ? record.hexes : [])
            }
            if saved.own != nil { return Shade() }
        }
        return Shade(
            family: shownFamilies.first,
            secondaryFamily: saved.color.pattern == .split && shownFamilies.count > 1
                ? shownFamilies[1] : nil)
    }
}

nonisolated package extension ProductColorOut {
    var colorName: String? {
        color.name.flatMap { $0.isEmpty ? nil : $0 }
    }

    /// The color as its brand sells it: "Bramble Marine Blue", or the name alone without a brand.
    var sharedColorTitle: String? {
        colorName.map { name in brand.map { "\($0.name) \(name)" } ?? name }
    }

    /// Where the shown shade comes from, in a member's words. Nil when no shade is known.
    var shadeSource: String? {
        switch color.from {
        case .product: "This product only"
        case .brand:
            [sharedColorTitle, record.flatMap(\.sourcePhrase)].compactMap(\.self)
                .joined(separator: ", ")
        case .word: colorName.map { "Typical \($0)" }
        case .family: color.families.first.map { "Typical \($0.rawValue.lowercased())" }
        case .unrecognized, nil: nil
        }
    }
}

nonisolated private extension ColorRecord {
    var sourcePhrase: String? {
        switch source {
        case .manufacturer: "from the maker"
        case .photo: "from photo"
        case .ai: "estimated"
        case .member: "set by hand"
        case .unrecognized: nil
        }
    }
}
