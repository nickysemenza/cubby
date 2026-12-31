import CubbyKit
import Foundation
import Testing

@testable import CubbyPhotoServices

@Suite("Photo meal planner")
struct PhotoMealPlannerTests {
    private static let calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/Los_Angeles")!
        return calendar
    }()

    private static func date(_ day: String, _ time: String) -> Date {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = calendar.timeZone
        formatter.dateFormat = "yyyy-MM-dd HH:mm"
        return formatter.date(from: "\(day) \(time)")!
    }

    private static func photo(
        _ id: String, _ day: String, _ time: String, canStartMeal: Bool = true
    ) -> PhotoMealPlanner.Photo {
        .init(id: id, capturedAt: date(day, time), canStartMeal: canStartMeal)
    }

    private func plan(
        _ photos: [PhotoMealPlanner.Photo], _ meals: [PhotoMealPlanner.Meal], isComplete: Bool = true
    ) -> [String: PhotoMealPlanner.Placement] {
        PhotoMealPlanner.plan(
            photos: photos, meals: meals, isComplete: isComplete)
    }

    @Test func aSelectionAcrossDaysGoesToADifferentMealForEachSitting() {
        let placements = plan(
            [
                Self.photo("soup", "2026-03-03", "19:12"), Self.photo("soup-text", "2026-03-03", "19:13"),
                Self.photo("toast", "2026-03-04", "18:47"), Self.photo("toast-late", "2026-03-04", "19:20"),
                Self.photo("plate", "2026-03-05", "12:40"), Self.photo("bowl", "2026-03-05", "19:05"),
                Self.photo("bowl-end", "2026-03-05", "19:44"),
            ],
            [
                .init(id: "A", day: "2026-03-03", slot: "dinner"),
                .init(id: "B", day: "2026-03-04", slot: "dinner"),
                .init(id: "C", day: "2026-03-05", slot: "lunch"),
                .init(id: "D", day: "2026-03-05", slot: "dinner"),
            ])
        func meal(_ id: String) -> PhotoMealPlanner.Placement { .existing(mealID: id, matchesSlot: true) }
        #expect(
            placements == [
                "soup": meal("A"), "soup-text": meal("A"), "toast": meal("B"), "toast-late": meal("B"),
                "plate": meal("C"), "bowl": meal("D"), "bowl-end": meal("D"),
            ])
    }

    @Test func twoMealsAtTheSameTimeAreLeftToTheMember() {
        let placements = plan(
            [Self.photo("p", "2026-03-03", "19:00")],
            [
                .init(id: "B", day: "2026-03-03", slot: "dinner"),
                .init(id: "A", day: "2026-03-03", slot: "dinner"),
            ])
        #expect(placements == ["p": .choose(mealIDs: ["A", "B"])])
    }

    @Test func aNewMealIsOnlyProposedOnceEveryMealIsKnown() {
        let photos = [Self.photo("p", "2026-03-03", "19:00")]
        #expect(plan(photos, [], isComplete: false).isEmpty)
        #expect(plan(photos, []) == ["p": .new(day: "2026-03-03", slot: "dinner", sitting: "p")])
    }

    @Test func onlyAConfidentFoodPhotoStartsAMealButOthersJoinItsSitting() {
        let weak = Self.photo("weak", "2026-03-03", "19:10", canStartMeal: false)
        #expect(plan([weak], []).isEmpty)
        let sitting = plan([weak, Self.photo("sure", "2026-03-03", "19:00")], [])
        #expect(sitting["weak"] == .new(day: "2026-03-03", slot: "dinner", sitting: "sure"))
        #expect(sitting["weak"] == sitting["sure"])
    }

    @Test func dinnerPastMidnightBelongsToTheEveningBefore() {
        let late = Self.photo("late", "2026-03-04", "00:20")
        let dinner = PhotoMealPlanner.Meal(id: "A", day: "2026-03-03", slot: "dinner")
        #expect(plan([late], [dinner])["late"] == .existing(mealID: "A", matchesSlot: false))
        // Nothing says which day a lone midnight plate was for.
        #expect(plan([late], []).isEmpty)
        let sameDay = PhotoMealPlanner.Meal(id: "B", day: "2026-03-04", slot: "dinner")
        #expect(plan([late], [sameDay]).isEmpty)
    }

    @Test func daysFollowTheHouseholdClockAcrossADaylightSavingChange() {
        // Clocks go forward on this day; 19:00 local is already the next day in UTC.
        let photo = Self.photo("p", "2026-03-08", "19:00")
        let meal = PhotoMealPlanner.Meal(id: "A", day: "2026-03-08", slot: "dinner")
        #expect(plan([photo], [meal])["p"] == .existing(mealID: "A", matchesSlot: true))
    }

    @Test func aPhotoWithoutADateNeverGetsAGuessedMeal() {
        let undated = PhotoMealPlanner.Photo(id: "p", capturedAt: nil, canStartMeal: true)
        let meal = PhotoMealPlanner.Meal(id: "A", day: "2026-03-08", slot: "dinner")
        #expect(plan([undated], [meal]) == ["p": .undated])
    }

    @Test(arguments: [
        ("Europe/Rome", "2026-04-06T18:00:00Z", "2026-04-06T22:30:00Z", "2026-04-06", "dinner", true),
        // A 4:40 PM early dinner in Tokyo is 11:40 PM the prior night in California.
        ("Asia/Tokyo", "2026-02-06T07:40:00Z", "2026-02-06T15:30:00Z", "2026-02-06", "snack", false),
    ])
    func dinnerUsesTheLocalDayAndHour(
        zone: String, instant: String, afterMidnight: String, day: String, slot: String, exact: Bool
    ) throws {
        let date = try #require(ISO8601DateFormatter().date(from: instant))
        let zone = try #require(TimeZone(identifier: zone))
        let photo = PhotoMealPlanner.Photo(id: "p", capturedAt: date, canStartMeal: true, timeZone: zone)
        #expect(plan([photo], [])["p"] == .new(day: day, slot: slot, sitting: "p"))
        #expect(
            plan([photo], [.init(id: "dinner", day: day, slot: "dinner")])["p"]
                == .existing(mealID: "dinner", matchesSlot: exact))
        let late = PhotoMealPlanner.Photo(
            id: "late", capturedAt: try #require(ISO8601DateFormatter().date(from: afterMidnight)),
            canStartMeal: true, timeZone: zone)
        #expect(plan([late], [])["late"] == nil)
        #expect(
            plan([late], [.init(id: "dinner", day: day, slot: "dinner")])["late"]
                == .existing(mealID: "dinner", matchesSlot: false))
    }

    @Test func anUnlocatedPhotoCannotJoinTwoPlacesIntoOneNewMeal() {
        let dinner = Self.date("2026-03-03", "19:00")
        let photos: [PhotoMealPlanner.Photo] = [
            .init(
                id: "first", capturedAt: dinner, canStartMeal: true,
                coordinate: .init(latitude: 45.0, longitude: 9)),
            .init(id: "camera", capturedAt: dinner.addingTimeInterval(600), canStartMeal: true),
            .init(
                id: "second", capturedAt: dinner.addingTimeInterval(1200), canStartMeal: true,
                coordinate: .init(latitude: 45.036, longitude: 9)),
        ]
        let placements = plan(photos, [])
        #expect(placements["first"] == .new(day: "2026-03-03", slot: "dinner", sitting: "first"))
        #expect(placements["camera"] == placements["first"])
        #expect(placements["second"] == .new(day: "2026-03-03", slot: "dinner", sitting: "second"))
    }
}
