import CubbyKit
import Testing

@testable import CubbyCooking

@MainActor
struct MealStockTests {
    @Test func allocationStartsOnHouseholdSundayAcrossClockChanges() {
        #expect(ShoppingListInput.throughMealDay("2026-03-08")?.from.rawValue == "2026-03-08")
        #expect(ShoppingListInput.throughMealDay("2026-03-14")?.from.rawValue == "2026-03-08")
        #expect(ShoppingListInput.throughMealDay("2026-11-02")?.from.rawValue == "2026-11-01")
        #expect(ShoppingListInput.throughMealDay("2026-02-30") == nil)
    }
}
