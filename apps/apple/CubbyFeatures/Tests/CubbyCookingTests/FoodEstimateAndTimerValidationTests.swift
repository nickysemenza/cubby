import Testing

@testable import CubbyCooking

@MainActor
struct FoodEstimateAndTimerValidationTests {
    @Test func nonfiniteFoodNumbersCannotEnterAWrite() {
        var item = EditableFoodEstimateItem(
            name: "Synthetic food", calories: 25, protein: nil, carbs: nil, fat: nil)
        item.proteinText = "inf"
        item.fatText = "-2"
        item.amountValueText = "1e999"
        #expect(item.hasInvalidNumbers)
        #expect(item.nutrientsDictionary == ["kcal": 25])
        #expect(item.parsedAmount == nil)
        #expect(nonnegativeFoodNumber(" 0\n") == 0)
        #expect(!isInvalidFoodNumber(" "))
    }

    @Test func largeSpokenNumbersDoNotTrapAndStatedFiberSurvives() throws {
        let estimate = FoodEstimateEngine.parseHeuristic(
            "Synthetic food 100000000000000000000 kcal 3 g fiber")
        let item = try #require(estimate.items.first)
        #expect(item.name == "Synthetic food")
        #expect(item.nutrientsDictionary == ["kcal": 1e20, "fiber": 3])
    }

    @Test func fractionalMethodTimersUseTheWholeDuration() {
        #expect(
            RecipeStepTimers.timers(in: "Cook 1/2 hour then cool 1 1/2 hours").map(\.seconds) == [1800, 5400])
        #expect(RecipeStepTimers.timers(in: "Rest 1/4–1/2 hour").map(\.seconds) == [1800])
        #expect(RecipeStepTimers.timers(in: "Rest 1/0 hour").isEmpty)
    }

    @Test func outOfRangeMethodTimersDoNotTrap() {
        let huge = String(repeating: "9", count: 340)
        #expect(RecipeStepTimers.timers(in: "Cook 100000000000000000000 hours or rest \(huge) hours").isEmpty)
        #expect(RecipeStepTimers.timers(in: "Simmer 12–15 minutes").map(\.seconds) == [900])
    }
}
