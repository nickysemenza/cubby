import Testing

@testable import CubbyCooking

@MainActor
struct FoodEstimateValidationTests {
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
}
