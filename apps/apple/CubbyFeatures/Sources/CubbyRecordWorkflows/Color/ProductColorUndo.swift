import CubbyKit

/// What one save in the color editor changed, and how to put it back.
nonisolated package struct ProductColorUndo {
    let color: SavedColor?
    let own: SetProductColorInput?

    /// Nil when the save changed nothing that can be put back.
    init?(color: SavedColor? = nil, own: SetProductColorInput? = nil) {
        let changed = color.flatMap { $0.changed ? $0 : nil }
        guard changed != nil || own != nil else { return nil }
        self.color = changed
        self.own = own
    }

    package func callAsFunction(_ client: CubbyClient) async throws {
        if let color { try await client.undoColor(color) }
        if let own { try await client.setProductColor(own) }
    }
}

nonisolated extension ProductColorOut {
    /// Sets the product back to the shade it has now. Nil for an older product that keeps a shade
    /// without a family, which cannot be saved.
    var restoresOwn: SetProductColorInput? {
        guard let own else { return .init(productId: productId, own: nil, unset: unset) }
        return own.family.map { family in
            .init(
                productId: productId,
                own: .init(family: family, hex: own.hex, secondaryFamily: own.secondaryFamily))
        }
    }
}
