import Testing

@testable import CubbyCooking

@MainActor
struct PreparationDraftIdentityTests {
    @Test func retryKeepsTheDisplayedCookWhenItDisappears() {
        typealias Choice = RecipeQuickLogSheet.BatchChoice
        let displayed = Choice.retaining(nil, firstAvailableID: "original", lookupIncomplete: false)
        #expect(displayed == .existing("original"))
        #expect(Choice.retaining(displayed, firstAvailableID: "other", lookupIncomplete: true) == displayed)
        #expect(Choice.retaining(displayed, firstAvailableID: nil, lookupIncomplete: false) == displayed)
    }

    @Test func partialLookupCanSuggestACookButCannotImplicitlyStartABatch() {
        typealias Choice = RecipeQuickLogSheet.BatchChoice
        #expect(
            Choice.retaining(nil, firstAvailableID: "verified", lookupIncomplete: true)
                == .existing("verified"))
        #expect(Choice.retaining(nil, firstAvailableID: nil, lookupIncomplete: true) == nil)
        #expect(Choice.retaining(nil, firstAvailableID: nil, lookupIncomplete: false) == .new)
        #expect(Choice.retaining(.new, firstAvailableID: "later", lookupIncomplete: true) == .new)
    }

    @Test func sameSlotRefreshCannotReuseEditsForAnotherMeal() {
        let seeded = PreparationMealTarget(day: "2025-01-01", slot: .dinner, mealID: "original")
        #expect(seeded == PreparationMealTarget(day: "2025-01-01", slot: .dinner, mealID: "original"))
        #expect(seeded != PreparationMealTarget(day: "2025-01-01", slot: .dinner, mealID: "other"))
        #expect(seeded != PreparationMealTarget(day: "2025-01-01", slot: .dinner, mealID: nil))
        #expect(seeded != PreparationMealTarget(day: "2025-01-02", slot: .dinner, mealID: "original"))
    }
}
