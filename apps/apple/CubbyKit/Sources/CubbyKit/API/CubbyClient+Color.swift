import CubbyAPI

extension ProductColorOut {
    /// The product columns behind `own`. Only the shade editor sets them, so the product form and
    /// record leave them out.
    public static let storedKeys: Set<String> = ["colorFamily", "secondaryColorFamily", "colorSwatchHex"]
}

extension CubbyClient {
    /// One product's color, the brand or shared color behind it and the shades it can move to.
    public func productColor(of product: ProductCode) async throws -> ProductColorOut {
        try await native_color_productColor(body: .init(productId: product))
    }

    /// Saves a brand's color, or the shared word when `brandId` is nil.
    @discardableResult
    public func setColor(_ input: SetColorInput) async throws -> SavedColor {
        try await native_color_setColor(body: input)
    }

    /// Puts a color back as it was before `saved`. Refuses when it changed since.
    public func undoColor(_ saved: SavedColor) async throws {
        _ = try await native_color_undoColorChange(body: .init(id: saved.id, savedAt: saved.updatedAt))
    }

    /// Gives one product its own shade; nil `own` returns it to its brand's color.
    @discardableResult
    public func setProductColor(_ input: SetProductColorInput) async throws -> ProductColorOut {
        try await native_color_setProductColor(body: input)
    }
}
