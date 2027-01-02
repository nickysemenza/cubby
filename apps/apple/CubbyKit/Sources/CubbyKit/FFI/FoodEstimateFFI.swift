import CubbyFFI

/// Heuristic voice/text food estimate parser and macro-implied calorie calculation,
/// from the same Rust engine as the web fast-log sheet (`crates/recipebridge/src/food_estimate.rs`).
public enum FoodEstimateParser {
    public struct Amount: Hashable, Sendable {
        public let value: Double
        public let unit: String

        public init(value: Double, unit: String) {
            self.value = value
            self.unit = unit
        }
    }

    public struct Draft: Hashable, Sendable {
        public let id: String
        public let name: String
        public let amount: Amount?
        public let kcal: String
        public let protein: String
        public let carbs: String
        public let fat: String
        public let fiber: String
        public let isEstimate: Bool
        public let hasParsedMacros: Bool

        fileprivate init(_ ffi: CubbyFFI.FoodEstimateDraft) {
            id = ffi.id
            name = ffi.name
            amount = ffi.amount.map { Amount(value: $0.value, unit: $0.unit) }
            kcal = ffi.kcal
            protein = ffi.protein
            carbs = ffi.carbs
            fat = ffi.fat
            fiber = ffi.fiber
            isEstimate = ffi.isEstimate
            hasParsedMacros = ffi.hasParsedMacros
        }
    }

    public static func parseHeuristic(_ transcript: String) -> [Draft] {
        CubbyFFI.parseFoodEstimateHeuristic(transcript: transcript).map(Draft.init)
    }

    public static func impliedMacroKcal(protein: Double?, carbs: Double?, fat: Double?) -> Double? {
        CubbyFFI.impliedMacroKcal(protein: protein, carbs: carbs, fat: fat)
    }
}
