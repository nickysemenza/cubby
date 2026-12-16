import CubbyFFI

/// Portion factors and built-in conversions from the same Rust engine as web meal logging.
public enum RecipePortion {
    public struct Bounds: Hashable, Sendable {
        public let lower: Double
        public let upper: Double?

        public init(lower: Double, upper: Double? = nil) {
            self.lower = lower
            self.upper = upper
        }

        fileprivate var ffi: RecipePortionBounds {
            RecipePortionBounds(lower: lower, upper: upper)
        }
    }

    /// The requested share of the current batch. Authored yields and servings are at 1×.
    /// The cooked weight, when supplied, already includes the preparation scale.
    public static func factor(
        for amount: IngredientParser.Amount,
        yieldGrams: Bounds? = nil,
        yields: [IngredientParser.Amount] = [],
        servings: Bounds? = nil,
        scale: Double = 1
    ) -> Bounds? {
        CubbyFFI.recipePortionFactor(
            amount: amount.ffi, yieldGrams: yieldGrams?.ffi, yields: yields.map(\.ffi),
            servings: servings?.ffi, scale: scale
        ).map { Bounds(lower: $0.lower, upper: $0.upper) }
    }

    public static func unitKind(_ unit: String) -> String? {
        CubbyFFI.recipeUnitKind(unit: unit)
    }

    public static func convert(_ amount: IngredientParser.Amount, to unit: String) -> IngredientParser.Amount?
    {
        CubbyFFI.convertRecipeAmount(amount: amount.ffi, targetUnit: unit).map(IngredientParser.Amount.init)
    }
}

extension IngredientParser.Amount {
    public init(unit: String, value: Double, upperValue: Double? = nil) {
        self.init(value: value, upperValue: upperValue, unit: unit)
    }
}
