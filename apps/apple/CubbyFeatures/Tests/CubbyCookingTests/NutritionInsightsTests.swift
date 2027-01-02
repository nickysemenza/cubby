import CubbyKit
import Foundation
import Testing

@testable import CubbyCooking

@MainActor
struct NutritionInsightsTests {
    @Test func weekViewReadsServerInsightsDirectly() async throws {
        let insights = try decodeInsights(
            """
            {
              "completeness": { "settled": 5, "open": 2, "calorieGaps": 1, "summary": "5 settled · 2 open · 1 day with calorie gaps" },
              "contributors": {
                "actual": {
                  "foods": [
                    {
                      "id": "stew", "name": "Example stew", "kcalLower": 550, "kcalUpper": 550,
                      "isPartial": false, "isEstimated": false, "formattedKcal": "550 kcal",
                      "appearances": [
                        { "date": "2026-01-05", "kcalLower": 300, "kcalUpper": 300, "isPartial": false, "isPlanned": false },
                        { "date": "2026-01-06", "kcalLower": 250, "kcalUpper": 250, "isPartial": false, "isPlanned": false }
                      ]
                    }
                  ],
                  "gaps": [
                    {
                      "id": "2026-01-05|0", "name": "Example sauce", "date": "2026-01-05",
                      "kcal": null, "reasons": ["no_data"], "reasonLabels": ["Nutrition missing"]
                    }
                  ],
                  "gapCount": 3, "unlistedGapCount": 2, "unreportedDays": ["2026-01-07"]
                },
                "projected": { "foods": [], "gaps": [], "gapCount": 0, "unlistedGapCount": 0, "unreportedDays": [] }
              },
              "macroTrends": [
                {
                  "nutrient": "kcal", "label": "Calories", "unit": "kcal",
                  "averageLower": 1850, "averageUpper": 1850, "isPartial": false, "isEstimated": false,
                  "formattedAverage": "1,850 kcal", "days": 5, "unknownDays": 0, "incompleteDays": 1,
                  "goal": 1900, "formattedGoal": "1,900 kcal", "adherenceLabel": "On target", "adherenceTone": "positive"
                }
              ],
              "blocks": []
            }
            """)
        let model = NutritionInsightsModel(
            personID: "person-a", anchor: "2026-01-06", span: .week, firstWeekday: 2
        ) { _, start in
            DiaryWeekPayload(
                days: DiaryWeekMath.days(from: start).map { NutritionFixtures.day($0, status: .logged) },
                insights: insights)
        }
        await model.load()

        let avg = model.periodAverage(for: .calories)
        #expect(avg.formattedAverage == "1,850 kcal")
        #expect(avg.adherenceLabel == "On target")
        #expect(avg.adherenceTone == .positive)
        #expect(avg.days == 5)
        #expect(avg.incompleteDays == 1)

        let contributors = model.contributors(for: .actual)
        #expect(contributors.foods.map(\.name) == ["Example stew"])
        #expect(contributors.foods.first?.formattedKcal == "550 kcal")
        #expect(contributors.gaps.first?.reasonLabels == ["Nutrition missing"])
        #expect(contributors.unlistedGapCount == 2)
        #expect(contributors.unreportedDays == ["2026-01-07"])
        #expect(model.weekInsights?.completeness.summary == "5 settled · 2 open · 1 day with calorie gaps")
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
            return DiaryWeekPayload(
                days: DiaryWeekMath.days(from: start).map { NutritionFixtures.day($0, status: .empty) },
                insights: nil)
        }
        await model.load()
        #expect(model.dates.count == 31)
        #expect(model.loadedDays.count == 24)
        #expect(model.days["2026-03-10"] == nil)
        #expect(model.failure != nil)
        #expect(!model.isLoading)
    }

    @Test func changingPersonDropsTheOtherPersonsDaysAndInsights() async throws {
        let insights = try decodeInsights(
            """
            {
              "completeness": { "settled": 1, "open": 0, "calorieGaps": 0, "summary": "1 settled" },
              "contributors": {
                "actual": { "foods": [], "gaps": [], "gapCount": 0, "unlistedGapCount": 0, "unreportedDays": [] },
                "projected": { "foods": [], "gaps": [], "gapCount": 0, "unlistedGapCount": 0, "unreportedDays": [] }
              },
              "macroTrends": [],
              "blocks": []
            }
            """)
        let model = NutritionInsightsModel(
            personID: "person-a", anchor: "2026-03-03", span: .week, firstWeekday: 1
        ) { person, start in
            person == "person-a"
                ? DiaryWeekPayload(
                    days: [NutritionFixtures.day(start, status: .empty)], insights: insights)
                : DiaryWeekPayload(days: [], insights: nil)
        }
        await model.load()
        #expect(model.loadedDays.count == 1)
        #expect(model.weekInsights != nil)
        await model.show(span: .week, personID: "person-b")
        #expect(model.loadedDays.isEmpty)
        #expect(model.weekInsights == nil)
    }

    @Test func monthContributorsClipBoundaryWeekUnlistedGapsToAllowedDates() async throws {
        let interiorInsights = try decodeInsights(
            """
            {
              "completeness": { "settled": 7, "open": 0, "calorieGaps": 1, "summary": "7 settled" },
              "contributors": {
                "actual": {
                  "foods": [],
                  "gaps": [
                    {
                      "id": "2026-03-09|0", "name": "Interior sauce", "date": "2026-03-09",
                      "kcal": null, "reasons": ["no_data"], "reasonLabels": ["Nutrition missing"]
                    }
                  ],
                  "gapCount": 3, "unlistedGapCount": 2, "unreportedDays": []
                },
                "projected": { "foods": [], "gaps": [], "gapCount": 0, "unlistedGapCount": 0, "unreportedDays": [] }
              },
              "macroTrends": [],
              "blocks": []
            }
            """)
        // Boundary week 2026-03-29..2026-04-04 spans March (29–31) and April (1–4).
        // March 29 has 2 gaps total (1 listed, 1 unlisted). April 1 has 1 listed + 4 unlisted.
        let boundaryInsights = try decodeInsights(
            """
            {
              "completeness": { "settled": 7, "open": 0, "calorieGaps": 2, "summary": "7 settled" },
              "contributors": {
                "actual": {
                  "foods": [],
                  "gaps": [
                    {
                      "id": "2026-03-29|0", "name": "March dressing", "date": "2026-03-29",
                      "kcal": null, "reasons": ["no_data"], "reasonLabels": ["Nutrition missing"]
                    },
                    {
                      "id": "2026-04-01|0", "name": "April snack", "date": "2026-04-01",
                      "kcal": null, "reasons": ["no_data"], "reasonLabels": ["Nutrition missing"]
                    }
                  ],
                  "gapCount": 7, "unlistedGapCount": 5, "unreportedDays": ["2026-04-02"]
                },
                "projected": { "foods": [], "gaps": [], "gapCount": 0, "unlistedGapCount": 0, "unreportedDays": [] }
              },
              "macroTrends": [],
              "blocks": []
            }
            """)
        let model = NutritionInsightsModel(
            personID: "person-a", anchor: "2026-03-15", span: .month, firstWeekday: 1
        ) { _, start in
            let days = DiaryWeekMath.days(from: start).map { date in
                let gapCount: Int? =
                    switch date {
                    case "2026-03-29": 2
                    case "2026-03-30", "2026-03-31": 0
                    case "2026-04-01": 5
                    default: nil
                    }
                return NutritionFixtures.day(date, status: .logged, actualGapCount: gapCount)
            }
            let insights: DiaryWeekInsights? =
                switch start {
                case "2026-03-08": interiorInsights
                case "2026-03-29": boundaryInsights
                default: nil
                }
            return DiaryWeekPayload(days: days, insights: insights)
        }
        await model.load()

        let contributors = model.contributors(for: .actual)
        #expect(contributors.gaps.map(\.date) == ["2026-03-09", "2026-03-29"])
        // 2 unlisted from interior week + 1 unlisted from March 29 (April's 4 unlisted gaps excluded).
        #expect(contributors.unlistedGapCount == 3)
        #expect(contributors.gapCount == 5)
        #expect(contributors.unreportedDays.isEmpty)
    }

    private func decodeInsights(_ json: String) throws -> DiaryWeekInsights {
        try JSONDecoder.cubby().decode(DiaryWeekInsights.self, from: Data(json.utf8))
    }
}
