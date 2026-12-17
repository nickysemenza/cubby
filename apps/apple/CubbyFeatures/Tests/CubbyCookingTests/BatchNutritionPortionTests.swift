import CubbyKit
import Testing

@testable import CubbyCooking

@MainActor
struct BatchNutritionPortionTests {
    @Test func scaledCookUsesRangedEquivalentAndKeepsMissingNutrients() throws {
        let batch = BatchNutrition(
            totals: MacroRollup(manual: ["kcal": 1_200]), yieldGrams: nil, servings: nil,
            yields: [.init(unit: "loaf", value: 1), .init(unit: "cup", value: 2, upperValue: 3)],
            scale: 2)
        let share = try #require(batch.portion(1.5, unit: "cup", upperValue: 2))
        #expect(share.calories.bounds == MeasuredBounds(lower: 300, upper: 600))
        #expect(share.protein == .missing)
    }

    @Test func measuredCookedWeightTakesPrecedenceOverAuthoredWeight() throws {
        let batch = BatchNutrition(
            totals: MacroRollup(manual: ["kcal": 1_200]), yieldGrams: MeasuredBounds(800), servings: nil,
            yields: [.init(unit: "g", value: 600)], scale: 2)
        let share = try #require(batch.portion(200, unit: "grams"))
        #expect(share.calories.bounds == MeasuredBounds(300))
    }

    @Test func switchingServingsToWeightUsesTheCurrentCookAndRejectsRanges() {
        let exact = BatchNutrition(
            totals: MacroRollup(), yieldGrams: MeasuredBounds(800), servings: MeasuredBounds(4), scale: 2)
        let serving = DiaryAmount(value: 1.5, unit: "serving")
        #expect(exact.convert(serving, to: "g") == DiaryAmount(value: 150, unit: "g"))
        #expect(exact.convert(.init(value: 150, unit: "g"), to: "serving") == serving)

        let ranged = BatchNutrition(
            totals: MacroRollup(), yieldGrams: MeasuredBounds(lower: 700, upper: 900),
            servings: MeasuredBounds(4))
        #expect(ranged.convert(serving, to: "g") == nil)
    }
}
