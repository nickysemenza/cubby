import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

/// Shared with `apps/web/src/lib/household-date.unit.test.ts`: both clients cut the household's
/// day at the same instants (`packages/schemas/golden-vectors/household-day.json`).
@Suite("HouseholdDay")
struct HouseholdDayTests {
    private struct Day: Decodable {
        let instant: String
        let day: String
    }
    private struct File: Decodable {
        let timeZone: String
        let days: [Day]
    }

    @Test func usesTheSharedHouseholdZone() throws {
        let file = try GoldenVectors.decode(File.self, named: "household-day")
        #expect(HouseholdDay.timeZone.identifier == file.timeZone)
    }

    @Test func cutsTheDayAtTheSharedInstants() throws {
        let file = try GoldenVectors.decode(File.self, named: "household-day")
        let parser = ISO8601DateFormatter()
        for vector in file.days {
            let instant = try #require(parser.date(from: vector.instant))
            #expect(HouseholdDay.string(for: instant) == vector.day, "instant \(vector.instant)")
        }
    }

    @Test func mealSummaryDefaultsUseTheEffectiveHouseholdDay() throws {
        let now = try #require(DatePresentation.parse("2026-01-05T07:30:00Z"))
        let past = MealSummaryDay(raw: .object(["date": .string("2026-01-03")]))
        let today = MealSummaryDay(raw: .object(["date": .string("2026-01-04")]))
        let future = MealSummaryDay(raw: .object(["date": .string("2026-01-05")]))
        let missing = MealSummaryDay(raw: .object([:]))
        let invalid = MealSummaryDay(raw: .object(["date": .string("2026-02-30")]))
        let enveloped = MealSummaryDay(
            raw: .object([
                "date": .string("2026-01-05"),
                "fields": .object([
                    "date": .object([
                        "result": .object([
                            "kind": .string("live"),
                            "decision": .object([
                                "outcome": .object(["kind": .string("value"), "value": .string("2026-01-03")])
                            ]),
                        ])
                    ])
                ]),
            ]))
        #expect(!past.isAhead(now: now))
        #expect(today.isAhead(now: now))
        #expect(future.isAhead(now: now))
        #expect(missing.isAhead(now: now))
        #expect(invalid.isAhead(now: now))
        #expect(invalid.value == nil)
        #expect(enveloped.value == past.value)
        #expect(!enveloped.isAhead(now: now))
    }
}
