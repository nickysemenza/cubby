import CubbyKit
import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyCooking

struct MealRepeatTests {
    @Test func eachCommandSendsOnlyItsOwnDates() {
        let meal = MealRepeat.meal(id: "MEL-0001", onto: "2027-01-04")
        #expect(meal.operation == "meal.duplicate")
        #expect(meal.body == .object(["mealId": .string("MEL-0001"), "date": .string("2027-01-04")]))

        let day = MealRepeat.day("2027-01-03", onto: "2027-01-04")
        #expect(day.operation == "meal.copyRange")
        #expect(
            day.body
                == .object([
                    "from": .string("2027-01-03"), "to": .string("2027-01-03"),
                    "targetFrom": .string("2027-01-04"),
                ]))
    }

    @Test(arguments: [
        ("2026-03-09", "2026-03-02", "2026-03-08"), ("2026-11-02", "2026-10-26", "2026-11-01"),
    ])
    func lastWeekKeepsSevenCalendarDaysAcrossDaylightSaving(start: String, from: String, to: String) {
        #expect(MealRepeat.lastWeek(onto: start) == .lastWeek(from: from, to: to, onto: start))
    }

    @Test func feedbackSaysPlannedAndReportsAnEmptySource() throws {
        let day = MealRepeat.day("2027-01-03", onto: "2027-01-04")
        #expect(day.copiedCount(in: .object(["copied": .number(2)])) == 2)
        #expect(day.feedback(copied: 2).hasPrefix("2 meals planned for"))
        #expect(day.feedback(copied: 0) == "No meals found on that day to copy.")
        let week = try #require(MealRepeat.lastWeek(onto: "2027-01-04"))
        #expect(week.feedback(copied: 0) == "No meals found last week to copy.")
        #expect(MealRepeat.lastWeek(onto: "not a date") == nil)
    }

    @MainActor @Test(.serialized, arguments: [0, 2])
    func onlyACopyChangesTheDiaryAndItsBanner(copied: Int) async throws {
        let operations = Mutex<[String]>([])
        let session = StubURLProtocol<Self>.session { request in
            let operation = request.url?.lastPathComponent ?? ""
            operations.withLock { $0.append(operation) }
            guard operation == "meal.copyRange" else { throw URLError(.resourceUnavailable) }
            return .operation(request, (200, Data(#"{"copied":\#(copied)}"#.utf8)))
        }
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("synthetic"), for: "example.invalid")
        var mutations = 0
        let model = NutritionDiaryModel(
            day: "2027-01-04",
            client: CubbyClient(
                baseURL: URL(string: "https://example.invalid")!,
                credentials: CredentialProvider(host: "example.invalid", store: store),
                session: session),
            onMealMutation: { mutations += 1 })
        let week = try #require(MealRepeat.lastWeek(onto: "2027-01-04"))

        #expect(try await model.repeatMeals(week) == copied)
        #expect(!model.isMutating)
        if copied == 0 {
            // The sheet explains; no success banner or reload follows it out.
            #expect(model.bannerMessage == nil)
            #expect(mutations == 0)
            #expect(operations.withLock { $0 } == ["meal.copyRange"])
        } else {
            #expect(model.bannerMessage == week.feedback(copied: copied))
            #expect(mutations == 1)
        }
    }
}
