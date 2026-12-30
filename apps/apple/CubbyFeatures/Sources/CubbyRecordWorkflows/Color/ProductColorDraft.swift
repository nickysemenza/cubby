import CubbyDesignSystem
import CubbyKit
import Foundation

/// An unsaved color change. By default it edits the color the product's brand shares across its
/// products, or the shared word when the product has no brand; it can also set one product apart.
nonisolated package struct ProductColorDraft: Equatable {
    package enum Scope: Hashable {
        /// The brand's color, or the shared word without a brand. Always one shade.
        case shared
        /// Only this product, which may also name a second family.
        case product
    }

    package enum Change: Equatable {
        /// Choosing the shared color also returns a product with its own shade to it.
        case shared(SetColorInput, clearsOwn: SetProductColorInput?)
        case product(SetProductColorInput)
    }

    private struct Shade: Equatable {
        var family: ProductColorFamily?
        var hex: ProductSwatchHex?
        var secondaryFamily: ProductColorFamily?
    }

    package let saved: ProductColorOut
    package private(set) var scope: Scope
    private var shade: Shade

    package init(_ saved: ProductColorOut) {
        self.saved = saved
        let scope: Scope = saved.own == nil && saved.colorName != nil ? .shared : .product
        self.scope = scope
        shade = Self.savedShade(in: saved, scope: scope)
    }

    package var family: ProductColorFamily? {
        get { shade.family }
        set { shade.family = newValue }
    }

    package var secondaryFamily: ProductColorFamily? {
        get { shade.secondaryFamily }
        set { shade.secondaryFamily = scope == .product ? newValue : nil }
    }

    /// The exact shade. Nil lets the server use the shared or family shade.
    package var hex: ProductSwatchHex? {
        get { shade.hex }
        set { shade.hex = newValue }
    }

    package var isDirty: Bool { shade != Self.savedShade(in: saved, scope: scope) }

    /// The shades to draw: the exact one, else what each family already shows.
    package var shownHexes: [ProductSwatchHex] {
        if scope == .shared, saved.mixesNamedColors, !isDirty { return saved.color.hexes }
        let main = shade.hex ?? shade.family.flatMap { inheritedHex($0, at: 0) }
        guard let main else { return [] }
        let second = shade.secondaryFamily.flatMap { inheritedHex($0, at: 1) }
        return [main] + [second].compactMap(\.self)
    }

    /// Each level keeps its own values, so switching starts from what that level has saved.
    package mutating func select(_ scope: Scope) {
        guard scope != self.scope, scope == .product || saved.colorName != nil else { return }
        self.scope = scope
        shade = Self.savedShade(in: saved, scope: scope)
    }

    package var change: Change? {
        guard isDirty, let family = shade.family else { return nil }
        switch scope {
        case .shared:
            guard let name = saved.sharedRecord?.name ?? saved.colorName else { return nil }
            return .shared(
                SetColorInput(
                    name: name, brandId: saved.brand?.id, family: family, hex: .value(shade.hex)),
                clearsOwn: saved.own == nil ? nil : clearOwn)
        case .product:
            return .product(
                SetProductColorInput(
                    productId: saved.productId,
                    own: .init(
                        family: family, hex: shade.hex, secondaryFamily: shade.secondaryFamily)))
        }
    }

    /// Returns the product to its brand's color.
    package var clearOwn: SetProductColorInput {
        SetProductColorInput(productId: saved.productId, own: nil)
    }

    private func inheritedHex(_ family: ProductColorFamily, at index: Int) -> ProductSwatchHex? {
        // The resolved shade still stands while its family does. An exact shade being cleared, or
        // one that belongs to the other level, does not.
        let clearsExactShade = index == 0 && Self.savedShade(in: saved, scope: scope).hex != nil
        let belongsToOtherLevel = scope == .shared && saved.own != nil
        let color = saved.color
        if !clearsExactShade, !belongsToOtherLevel, color.families.indices.contains(index),
            color.families[index] == family, color.hexes.indices.contains(index)
        {
            return color.hexes[index]
        }
        return saved.families.first { $0.family == family }?.hex
    }

    private static func savedShade(in saved: ProductColorOut, scope: Scope) -> Shade {
        let shown = saved.color.families
        switch scope {
        case .product:
            if let own = saved.own {
                return Shade(
                    family: own.family ?? shown.first, hex: own.hex,
                    secondaryFamily: own.secondaryFamily)
            }
            return Shade(
                family: shown.first,
                secondaryFamily: saved.color.pattern == .split ? shown.dropFirst().first : nil)
        case .shared:
            guard let record = saved.record else {
                return Shade(family: saved.own == nil ? shown.first : nil)
            }
            // A shared word standing in for the brand lends its family, not an exact shade.
            return Shade(family: record.family, hex: saved.sharedRecord?.hex)
        }
    }
}

nonisolated package extension ProductColorOut {
    var colorName: String? {
        color.name.flatMap { $0.isEmpty ? nil : $0 }
    }

    /// The brand's own color, or the shared word when the product has no brand. A word behind a
    /// branded product is only its fallback.
    var sharedRecord: ColorRecord? {
        record.flatMap { ($0.brand == nil) == (brand == nil) ? $0 : nil }
    }

    /// A name such as "Black / Gold" that has no entry and draws each color in it.
    var mixesNamedColors: Bool {
        own == nil && sharedRecord == nil && [.split, .many].contains(color.pattern)
    }

    /// The color as its brand sells it: "Bramble Marine Blue", or the name alone without a brand.
    var sharedColorTitle: String? {
        colorName.map { name in brand.map { "\($0.name) \(name)" } ?? name }
    }

    /// Where the shown shade comes from, in a member's words.
    var shadeSource: String {
        if own != nil { return "This product only" }
        if let drawingPhrase = color.resolvedDrawing?.sourcePhrase {
            return drawingPhrase
        }
        return switch color.from {
        case .product: "This product only"
        case .brand:
            [sharedColorTitle, record.flatMap(\.sourcePhrase)].compactMap(\.self)
                .joined(separator: ", ")
        case .word: "Typical \(record?.name ?? colorName ?? "shade")"
        case .family: "Uses the family’s standard shade"
        case .unrecognized, nil: color.pattern == .many ? "Several colors" : "No shade yet"
        }
    }
}

nonisolated private extension ProductColorDrawing {
    var sourcePhrase: String? {
        switch kind {
        case .clear: "See-through"
        case .rainbow, .segments: "Several colors"
        case .stripe, .plaid, .dots, .leopard, .snake: "Patterned"
        case .unrecognized: nil
        }
    }
}

nonisolated private extension ColorRecord {
    var sourcePhrase: String? {
        switch source {
        case .manufacturer: "from the maker"
        case .photo: "from a photo"
        case .ai: "suggested"
        case .member: "set by you"
        case .unrecognized: nil
        }
    }
}
