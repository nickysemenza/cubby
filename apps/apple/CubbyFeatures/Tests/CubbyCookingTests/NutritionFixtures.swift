import CubbyKit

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
}
