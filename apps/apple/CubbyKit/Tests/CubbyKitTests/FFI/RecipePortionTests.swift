import CubbyKit
import Testing

struct RecipePortionTests {
    @Test func explicitServingCountOverridesYieldAndScalesWithTheBatch() {
        let factor = RecipePortion.factor(
            for: .init(unit: "portions", value: 2, upperValue: 3),
            yields: [.init(unit: "serving", value: 3)],
            servings: .init(lower: 4, upper: 5), scale: 2)
        #expect(factor == .init(lower: 0.2, upper: 0.375))
    }

    @Test func equivalentCountAtPreparationScaleKeepsBothBounds() {
        let factor = RecipePortion.factor(
            for: .init(unit: "slices", value: 2, upperValue: 4),
            yields: [.init(unit: "loaf", value: 1), .init(unit: "slice", value: 8)],
            scale: 2)
        #expect(factor == .init(lower: 0.125, upper: 0.25))
    }

    @Test func wholeBatchAndBaseRecipeHaveDistinctFactors() {
        #expect(
            RecipePortion.factor(for: .init(unit: "batch", value: 1), scale: 2) == .init(lower: 1))
        #expect(
            RecipePortion.factor(for: .init(unit: "recipe", value: 1), scale: 2) == .init(lower: 0.5))
        #expect(RecipePortion.factor(for: .init(unit: "g", value: 1), scale: 2) == nil)
    }

    @Test func conversionUsesCanonicalKindsAndPreservesRanges() throws {
        #expect(RecipePortion.unitKind(" Ounces ") == "weight")
        #expect(RecipePortion.unitKind("fl oz") == "volume")
        #expect(RecipePortion.convert(.init(unit: "fl oz", value: 2), to: "g") == nil)
        let grams = try #require(
            RecipePortion.convert(.init(unit: "mg", value: 500, upperValue: 750), to: "g"))
        #expect(grams == .init(unit: "g", value: 0.5, upperValue: 0.75))
        let ounces = try #require(RecipePortion.convert(.init(unit: "g", value: 28.3495), to: "oz"))
        #expect(abs(ounces.value - 1) < 0.00001)
    }
}
