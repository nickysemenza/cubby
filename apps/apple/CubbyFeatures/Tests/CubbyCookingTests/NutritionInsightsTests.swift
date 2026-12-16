import CubbyKit
import Testing

@testable import CubbyCooking

@MainActor
struct NutritionInsightsTests {
    private typealias Fixtures = NutritionFixtures

    @Test func averageLeavesOutDaysItCannotSupport() {
        let days = [
            Fixtures.day("2026-01-05", eaten: MeasuredAmount(MeasuredBounds(lower: 1000, upper: 1200))),
            Fixtures.day("2026-01-06", eaten: MeasuredAmount(MeasuredBounds(2000))),
            Fixtures.day("2026-01-07", eaten: .missing),
            Fixtures.day("2026-01-08", eaten: MeasuredAmount(MeasuredBounds(300)), review: .partial),
            Fixtures.day("2026-01-09", status: .empty),
        ]
        let average = NutrientTrend(.calories, days: days).average
        #expect(average.amount.bounds == MeasuredBounds(lower: 1500, upper: 1600))
        #expect(average.days == 2)
        #expect(average.unknownDays == 1)
        #expect(average.incompleteDays == 1)
    }

    @Test func averageOfOnlyUnknownDaysIsUnknownNotZero() {
        let trend = NutrientTrend(.calories, days: [Fixtures.day("2026-01-05", eaten: .missing)])
        #expect(trend.average.amount.bounds == nil)
        #expect(trend.average.amount.hasMissing)
        #expect(NutrientTrend(.calories, days: []).average.amount.isEmpty)
    }

    @Test func contributorsAddUpAcrossDaysAndCountUnlistedGaps() throws {
        func side(_ foods: [JSONValue], gaps: [JSONValue] = [], gapCount: Int = 0) -> JSONValue {
            ["largest": .array(foods), "gaps": .array(gaps), "gapCount": .number(Double(gapCount))]
        }
        func food(
            _ name: String, _ kcal: JSONValue, state: String = "logged", reasons: [JSONValue] = []
        ) -> JSONValue {
            [
                "name": .string(name), "intakeState": .string(state), "kcal": kcal,
                "gapReasons": .array(reasons),
            ]
        }
        func day(_ date: String, _ contributors: JSONValue) throws -> DiaryWeekDaySummary {
            let base = Fixtures.day(date, eaten: MeasuredAmount(MeasuredBounds(500)))
            return DiaryWeekDaySummary(
                date: base.date, status: base.status, entries: 1, eaten: 1, planned: 0, skipped: 0,
                actual: base.actual, projected: base.projected, review: nil, reviewNote: nil, target: nil,
                contributors: try contributors.decoded(DiaryDayCalorieContributors.self))
        }
        let days = [
            try day(
                "2026-01-05",
                [
                    "actual": side(
                        [food("Example stew", 300), food("Example bread", 350)],
                        gaps: [food("Example sauce", .null, reasons: ["no_data"])], gapCount: 3),
                    "projected": side([]),
                ]),
            try day(
                "2026-01-06",
                ["actual": side([food("example stew", 250)]), "projected": side([])]),
            Fixtures.day("2026-01-07", eaten: MeasuredAmount(MeasuredBounds(400))),
        ]
        let result = DiaryWeekContributors(days: days, basis: .actual)
        #expect(result.foods.map(\.name) == ["Example stew", "Example bread"])
        #expect(result.foods.first?.calories.bounds == MeasuredBounds(550))
        #expect(result.foods.first?.appearances.map(\.date) == ["2026-01-05", "2026-01-06"])
        #expect(result.gaps.map(\.name) == ["Example sauce"])
        #expect(result.gaps.first?.calories.bounds == nil)
        #expect(result.unlistedGapCount == 2)
        #expect(result.unreportedDays == ["2026-01-07"])
    }

    @Test func completenessNeverCountsUnloadedOrFutureDaysAsIncomplete() {
        let days = [
            Fixtures.day("2026-01-01", eaten: MeasuredAmount(MeasuredBounds(1800))),
            Fixtures.day("2026-01-02", status: .empty),
            Fixtures.day("2026-01-03", eaten: .missing, review: .complete),
            Fixtures.day("2026-01-04", status: .empty, review: .fasting),
            Fixtures.day("2026-01-06", status: .empty),
        ]
        let result = DiaryCompleteness(
            dates: (1...6).map { "2026-01-0\($0)" },
            days: Dictionary(uniqueKeysWithValues: days.map { ($0.date, $0) }), today: "2026-01-05")
        #expect(result.settled == 3)
        #expect(result.open == 1)
        #expect(result.calorieGaps == 1)
        #expect(result.notLoaded == 1)
        #expect(DiaryDayRecord(days[4], today: "2026-01-05") == .upcoming)
    }

    @Test func monthMathCoversTheMonthAndClampsShortMonths() {
        #expect(DiaryMonthMath.days(inMonthOf: "2028-02-10").count == 29)
        let starts = DiaryMonthMath.weekStarts(inMonthOf: "2026-03-15", firstWeekday: 1)
        #expect(starts == ["2026-03-01", "2026-03-08", "2026-03-15", "2026-03-22", "2026-03-29"])
        #expect(DiaryMonthMath.weekStarts(inMonthOf: "2026-08-15", firstWeekday: 1).count == 6)
        #expect(DiaryMonthMath.shiftMonth("2026-01-31", by: 1) == "2026-02-28")
    }

    @Test func aFailedWeekLeavesItsDaysUnknownAndKeepsTheRest() async {
        struct Unavailable: Error {}
        let model = NutritionInsightsModel(
            personID: "person-a", anchor: "2026-03-15", span: .month, firstWeekday: 1
        ) { _, start in
            if start == "2026-03-08" { throw Unavailable() }
            return DiaryWeekMath.days(from: start).map { NutritionFixtures.day($0, status: .empty) }
        }
        await model.load()
        #expect(model.dates.count == 31)
        #expect(model.loadedDays.count == 24)
        #expect(model.days["2026-03-10"] == nil)
        #expect(model.failure != nil)
        #expect(!model.isLoading)
    }

    @Test func changingPersonDropsTheOtherPersonsDays() async {
        let model = NutritionInsightsModel(
            personID: "person-a", anchor: "2026-03-03", firstWeekday: 1
        ) { person, start in
            person == "person-a" ? [NutritionFixtures.day(start, status: .empty)] : []
        }
        await model.load()
        #expect(model.loadedDays.count == 1)
        await model.show(span: .week, personID: "person-b")
        #expect(model.loadedDays.isEmpty)
    }
}
