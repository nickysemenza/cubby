import CubbyKit
import Testing

@testable import CubbyCooking

@MainActor
struct MealStockTests {
    @Test func liveAllocationExcludesPastMealsAndIncludesEarlierPlansAcrossSunday() {
        #expect(
            ShoppingListInput.throughMealDay("2026-03-11", today: "2026-03-10")?.from.rawValue == "2026-03-10"
        )
        #expect(
            ShoppingListInput.throughMealDay("2026-03-15", today: "2026-03-10")?.from.rawValue == "2026-03-10"
        )
    }
    @Test func allocationStartsOnHouseholdSundayAcrossClockChanges() {
        #expect(
            ShoppingListInput.throughMealDay("2026-03-08", today: "2026-12-01")?.from.rawValue == "2026-03-08"
        )
        #expect(
            ShoppingListInput.throughMealDay("2026-03-14", today: "2026-12-01")?.from.rawValue == "2026-03-08"
        )
        #expect(
            ShoppingListInput.throughMealDay("2026-11-02", today: "2026-12-01")?.from.rawValue == "2026-11-01"
        )
        #expect(ShoppingListInput.throughMealDay("2026-02-30", today: "2026-12-01") == nil)
    }
}
