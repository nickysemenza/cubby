import CubbyDesignSystem
import CubbyKit
import Foundation

/// Which entries a figure counts: only what was eaten, or the day with its plans included.
enum DiaryIntakeBasis: Hashable, CaseIterable {
    case actual
    case projected

    var title: String {
        switch self {
        case .actual: "Eaten"
        case .projected: "With planned"
        }
    }
}

/// View adapter over server `DiaryWeekBasisContributors` (one week directly, or merged across a
/// month's loaded weeks without recomputing labels or classification locally).
struct DisplayedContributors {
    struct Appearance: Hashable, Identifiable {
        var id: String { date }
        let date: String
        let calories: MeasuredAmount
        let isPlanned: Bool
    }

    struct Food: Identifiable {
        let id: String
        let name: String
        let calories: MeasuredAmount
        let formattedKcal: String
        let appearances: [Appearance]
        let isEstimated: Bool
    }

    struct Gap: Identifiable {
        let id: String
        let name: String
        let date: String
        let calories: MeasuredAmount
        let reasonLabels: [String]
    }

    let foods: [Food]
    let gaps: [Gap]
    let gapCount: Int
    let unlistedGapCount: Int
    let unreportedDays: [String]

    var isEmpty: Bool { foods.isEmpty && gaps.isEmpty && unreportedDays.isEmpty }

    static let empty = DisplayedContributors()

    private init() {
        foods = []
        gaps = []
        gapCount = 0
        unlistedGapCount = 0
        unreportedDays = []
    }

    /// Direct view adapter for a single server `DiaryWeekBasisContributors`.
    init(server: DiaryWeekBasisContributors) {
        foods = server.foods.map { food in
            Food(
                id: food.id, name: food.name,
                calories: MeasuredAmount(
                    MeasuredBounds(lower: food.kcalLower, upper: food.kcalUpper),
                    isPartial: food.isPartial),
                formattedKcal: food.formattedKcal,
                appearances: food.appearances.map { app in
                    Appearance(
                        date: app.date.rawValue,
                        calories: MeasuredAmount(
                            MeasuredBounds(lower: app.kcalLower, upper: app.kcalUpper),
                            isPartial: app.isPartial),
                        isPlanned: app.isPlanned)
                },
                isEstimated: food.isEstimated)
        }
        gaps = server.gaps.map { gap in
            Gap(
                id: gap.id, name: gap.name, date: gap.date.rawValue,
                calories: MeasuredAmount(gap.kcal), reasonLabels: gap.reasonLabels)
        }
        gapCount = server.gapCount
        unlistedGapCount = server.unlistedGapCount
        unreportedDays = server.unreportedDays.map(\.rawValue)
    }

    /// One server week contributor slice paired with the calendar dates that week spans.
    struct WeekSlice {
        let dates: [String]
        let contributors: DiaryWeekBasisContributors
    }

    /// Combines multiple server week contributor slices clipped to the active month's dates.
    init(
        merging slices: [WeekSlice],
        allowedDates: Set<String>,
        gapCountByDate: [String: Int] = [:]
    ) {
        var names: [String: String] = [:]
        var byFood: [String: [String: Appearance]] = [:]
        var estimated: Set<String> = []
        var gapsByID: [String: Gap] = [:]
        var unlisted = 0
        var unreported: Set<String> = []

        for slice in slices {
            let week = slice.contributors
            for food in week.foods {
                let matching = food.appearances.filter { allowedDates.contains($0.date.rawValue) }
                guard !matching.isEmpty else { continue }
                names[food.id] = names[food.id] ?? food.name
                if food.isEstimated { estimated.insert(food.id) }
                for app in matching {
                    let date = app.date.rawValue
                    let amount = MeasuredAmount(
                        MeasuredBounds(lower: app.kcalLower, upper: app.kcalUpper),
                        isPartial: app.isPartial)
                    byFood[food.id, default: [:]][date] = Appearance(
                        date: date, calories: amount, isPlanned: app.isPlanned)
                }
            }
            var listedInMonth = 0
            for gap in week.gaps where allowedDates.contains(gap.date.rawValue) {
                gapsByID[gap.id] = Gap(
                    id: gap.id, name: gap.name, date: gap.date.rawValue,
                    calories: MeasuredAmount(gap.kcal), reasonLabels: gap.reasonLabels)
                listedInMonth += 1
            }
            let inMonthDates = slice.dates.filter { allowedDates.contains($0) }
            let isFullWeekInMonth = !slice.dates.isEmpty && inMonthDates.count == slice.dates.count
            if isFullWeekInMonth {
                unlisted += week.unlistedGapCount
            } else if week.unlistedGapCount > 0 {
                // Boundary weeks span outside `allowedDates`; only attribute unlisted gaps
                // backed by per-day gap counts inside the active month.
                let inMonthDayGaps = inMonthDates.compactMap { gapCountByDate[$0] }
                if !inMonthDayGaps.isEmpty {
                    let totalInMonth = inMonthDayGaps.reduce(0, +)
                    unlisted += min(week.unlistedGapCount, max(0, totalInMonth - listedInMonth))
                }
            }
            for day in week.unreportedDays where allowedDates.contains(day.rawValue) {
                unreported.insert(day.rawValue)
            }
        }

        foods = names.keys.map { id in
            let appearances = (byFood[id]?.values.sorted { $0.date < $1.date }) ?? []
            let total = appearances.reduce(MeasuredAmount.empty) { $0 + $1.calories }
            let isEst = estimated.contains(id)
            return Food(
                id: id, name: names[id] ?? id, calories: total,
                formattedKcal: MeasuredText.label(total, style: .calories, estimated: isEst),
                appearances: appearances, isEstimated: isEst)
        }
        .sorted {
            let lhs = $0.calories.bounds?.lower ?? 0
            let rhs = $1.calories.bounds?.lower ?? 0
            return lhs == rhs ? $0.name < $1.name : lhs > rhs
        }
        gaps = gapsByID.values.sorted { $0.date < $1.date }
        unlistedGapCount = unlisted
        gapCount = gaps.count + unlisted
        unreportedDays = unreported.sorted()
    }
}

/// Chart-series adapter for `NutrientTrendChart`: maps loaded days onto bar segments and the latest goal.
struct NutrientTrend {
    struct Day: Identifiable {
        var id: String { date }
        let date: String
        let actual: MeasuredAmount
        let projected: MeasuredAmount
        let goal: NutrientGoal?
        let isEstimated: Bool
        let projectedIsEstimated: Bool
        let certain: Double
        let isReviewedIncomplete: Bool
        let hasEaten: Bool
        let hasPlanned: Bool
    }

    let nutrient: DiaryNutrient
    let days: [Day]

    init(_ nutrient: DiaryNutrient, days: [DiaryWeekDaySummary]) {
        self.nutrient = nutrient
        self.days = days.map { day in
            let actual = day.actual[nutrient]
            let certain: Double =
                if day.eaten == 0 { 0 } else if let supported = day.certainNutrition {
                    supported[nutrient.rawValue, default: 0]
                } else { actual.certainLower(rough: day.actual.hasEstimates, stale: false) ?? 0 }
            return Day(
                date: day.date, actual: actual, projected: day.projected[nutrient],
                goal: nutrient.goal(in: day.target),
                isEstimated: day.actual.hasEstimates, projectedIsEstimated: day.projected.hasEstimates,
                certain: certain,
                isReviewedIncomplete: day.isReviewedIncomplete && day.review != .fasting,
                hasEaten: day.eaten > 0, hasPlanned: day.planned > 0)
        }
    }

    /// The goal to draw: the one in force on the latest day that has one.
    var goal: NutrientGoal? { days.last(where: { $0.goal != nil })?.goal }
}

/// Summary row shown above `NutrientTrendChart` (sourced directly from server `DiaryWeekMacroTrend`
/// for a week or any week row, or combined across loaded days for a month).
struct DisplayedMacroAverage: Equatable {
    let formattedAverage: String
    let spokenAverage: String
    let days: Int
    let unknownDays: Int
    let incompleteDays: Int
    let adherenceLabel: String?
    let adherenceTone: DiaryDayRecordStateTone

    var isEmpty: Bool { days + unknownDays + incompleteDays == 0 }

    init(server trend: DiaryWeekMacroTrend) {
        let empty = trend.days + trend.unknownDays + trend.incompleteDays == 0
        formattedAverage = empty ? "Nothing eaten" : trend.formattedAverage
        spokenAverage = empty ? "nothing eaten" : trend.formattedAverage
        days = trend.days
        unknownDays = trend.unknownDays
        incompleteDays = trend.incompleteDays
        adherenceLabel = trend.adherenceLabel
        adherenceTone = trend.adherenceTone
    }

    /// Month-wide summary across loaded month days when no single `diary.week` covers the month.
    init(monthNutrient nutrient: DiaryNutrient, days: [DiaryWeekDaySummary]) {
        let eaten = days.filter { $0.eaten > 0 }
        let usable = eaten.filter { !($0.isReviewedIncomplete && $0.review != .fasting) }
        let known = usable.filter { $0.actual[nutrient].bounds != nil }
        let total = known.reduce(MeasuredAmount.empty) { $0 + $1.actual[nutrient] }
        let amount =
            known.isEmpty
            ? (eaten.isEmpty ? MeasuredAmount.empty : .missing)
            : total.scaled(by: 1 / Double(known.count))
        let isEstimated = known.contains { $0.actual.hasEstimates }
        let empty = eaten.isEmpty
        formattedAverage =
            empty
            ? "Nothing eaten" : MeasuredText.label(amount, style: nutrient.style, estimated: isEstimated)
        spokenAverage =
            empty
            ? "nothing eaten" : MeasuredText.spoken(amount, style: nutrient.style, estimated: isEstimated)
        self.days = known.count
        unknownDays = usable.count - known.count
        incompleteDays = eaten.count - usable.count
        adherenceLabel = nil
        adherenceTone = .neutral
    }
}

/// Month arithmetic in the household time zone.
enum DiaryMonthMath {
    private static func calendar(firstWeekday: Int) -> Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = HouseholdDay.timeZone
        calendar.firstWeekday = firstWeekday
        return calendar
    }

    /// Every date of the month holding `day`.
    static func days(inMonthOf day: String) -> [String] {
        let calendar = calendar(firstWeekday: 1)
        guard let date = HouseholdDay.date(from: day),
            let range = calendar.range(of: .day, in: .month, for: date)
        else { return [] }
        let prefix = day.prefix(8)
        return range.map { "\(prefix)\($0 < 10 ? "0" : "")\($0)" }
    }

    /// The first day of each week that touches the month, so a month is four to six `diary.week` reads.
    static func weekStarts(
        inMonthOf day: String, firstWeekday: Int = Calendar.current.firstWeekday
    ) -> [String] {
        let days = days(inMonthOf: day)
        guard let first = days.first, let last = days.last,
            let start = DiaryWeekMath.weekStart(for: first, firstWeekday: firstWeekday)
        else { return [] }
        return (0..<6).compactMap { NutritionFormat.shiftDay(start, by: $0 * 7) }.filter { $0 <= last }
    }

    /// The same day of the neighbouring month, or its last day when that month is shorter.
    static func shiftMonth(_ day: String, by months: Int) -> String? {
        guard let date = HouseholdDay.date(from: day),
            let moved = calendar(firstWeekday: 1).date(byAdding: .month, value: months, to: date)
        else { return nil }
        return HouseholdDay.string(for: moved)
    }
}
