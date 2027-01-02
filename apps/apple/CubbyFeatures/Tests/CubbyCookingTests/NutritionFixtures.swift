import CubbyKit
import Foundation

@testable import CubbyCooking

/// Synthetic diary days.
enum NutritionFixtures {
    static func day(
        _ date: String, status: DiaryWeekDaySummary.Status = .logged, eaten: MeasuredAmount? = nil,
        projected: MeasuredAmount? = nil, planned: Int = 0, review: DayCompletenessReview? = nil,
        target: NutritionBudgetTarget? = nil, recordState: DiaryDayRecordState? = nil,
        actualGapCount: Int? = nil, projectedGapCount: Int? = nil
    ) -> DiaryWeekDaySummary {
        var actual = MacroRollup()
        if let eaten {
            actual.calories = eaten
            actual.entryCount = 1
        }
        var withPlans = MacroRollup()
        withPlans.calories = projected ?? eaten ?? .empty
        withPlans.entryCount = actual.entryCount + planned
        return DiaryWeekDaySummary(
            date: date, status: status, entries: withPlans.entryCount, eaten: actual.entryCount,
            planned: planned, skipped: 0, actual: actual, projected: withPlans, review: review,
            reviewNote: nil, target: target, recordState: recordState,
            actualGapCount: actualGapCount, projectedGapCount: projectedGapCount)
    }

    static let unavailable = #"{"status":"unavailable","reason":"no_data"}"#

    static func decodeFood(
        id: String,
        isEstimate: Bool = false,
        amountJSON: String = "null",
        caloriesJSON: String = unavailable,
        intakeState: String = "logged",
        intakeIntentJSON: String = "null",
        kcal: Int = 80,
        extraFieldsJSON: String = ""
    ) throws -> MealNutritionFood {
        let extra = extraFieldsJSON.isEmpty ? "" : ",\n \(extraFieldsJSON)"
        return try JSONDecoder.cubby().decode(
            MealNutritionFood.self,
            from: Data(
                """
                {"sourceKind":"manual","id":"\(id)","name":"Example food","isEstimate":\(isEstimate),
                 "meal":{"id":"MEL-0001","displayName":"Lunch","name":"Lunch","date":"2027-01-03",
                   "fields":{"mealType":"lunch"}},
                 "grams":null,"weight":\(unavailable),"batchShare":\(unavailable),
                 "totals":{"cost":\(unavailable),"nutrition":{},"macros":{
                   "calories":\(caloriesJSON),"protein":\(unavailable),"carbs":\(unavailable),
                   "fat":\(unavailable),"partial":true}},
                 "intakeState":"\(intakeState)","intakeIntent":\(intakeIntentJSON),"intakeSource":"explicit",
                 "nextTransitionAt":null,"amount":\(amountJSON),"nutrients":{"kcal":\(kcal)}\(extra)}
                """.utf8))
    }
}
