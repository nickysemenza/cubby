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

extension DiaryWeekDaySummary {
    func rollup(_ basis: DiaryIntakeBasis) -> MacroRollup {
        switch basis {
        case .actual: actual
        case .projected: projected
        }
    }

    /// Something was eaten whose calories are missing, still calculating, or stood in for by a proxy.
    var hasCalorieGaps: Bool {
        eaten > 0 && (actual.calories.bounds == nil || actual.calories.isPartial)
    }
}

extension DiaryCalorieGapReason {
    /// The same words the web diary uses.
    var label: String {
        switch self {
        case .noData: "Nutrition missing"
        case .yieldMissing: "Yield missing"
        case .totalsMissing: "Totals pending"
        case .totalsStale: "Totals stale"
        case .partial: "Known subtotal"
        case .missingAlternatives: "Some alternatives lack nutrition"
        case .estimated: "Rough estimate"
        case .unrecognized: "Incomplete evidence"
        }
    }
}

// MARK: - Weekly contributors

/// What `diary.week` reports as each day's largest calorie sources, combined across days. The server
/// lists at most three foods a day, so this ranks the listed foods and is never a full breakdown.
struct DiaryWeekContributors {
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
        let appearances: [Appearance]
        let isEstimated: Bool
    }

    struct Gap: Identifiable {
        let id: String
        let name: String
        let date: String
        let calories: MeasuredAmount
        let reasons: [DiaryCalorieGapReason]
    }

    /// Listed foods, most calories first.
    let foods: [Food]
    /// Listed gaps, oldest day first.
    let gaps: [Gap]
    /// Every gap the server counted, including the ones it did not list.
    let gapCount: Int
    /// Days with food on them for which the server sent no contributors.
    let unreportedDays: [String]

    var unlistedGapCount: Int { max(0, gapCount - gaps.count) }
    var isEmpty: Bool { foods.isEmpty && gaps.isEmpty && unreportedDays.isEmpty }

    /// The most foods the server lists for one day and one basis.
    static let listedPerDay = 3

    init(days: [DiaryWeekDaySummary], basis: DiaryIntakeBasis) {
        var order: [String] = []
        var names: [String: String] = [:]
        var appearances: [String: [Appearance]] = [:]
        var estimated: Set<String> = []
        var gaps: [Gap] = []
        var gapCount = 0
        var unreported: [String] = []

        for day in days {
            let counted = day.rollup(basis).entryCount
            guard let reported = day.contributors else {
                if counted > 0 { unreported.append(day.date) }
                continue
            }
            let side = basis == .actual ? reported.actual : reported.projected
            for food in side.largest {
                let key = Self.key(food.name)
                if names[key] == nil {
                    order.append(key)
                    names[key] = food.name
                }
                if food.gapReasons.contains(.estimated) { estimated.insert(key) }
                appearances[key, default: []].append(
                    Appearance(
                        date: day.date, calories: MeasuredAmount(food.kcal),
                        isPlanned: food.intakeState == .planned))
            }
            gapCount += side.gapCount
            for (index, gap) in side.gaps.enumerated() {
                gaps.append(
                    Gap(
                        id: "\(day.date)|\(index)", name: gap.name, date: day.date,
                        calories: MeasuredAmount(gap.kcal), reasons: gap.gapReasons))
            }
        }

        let combined = order.map { key in
            let days = appearances[key] ?? []
            return Food(
                id: key, name: names[key] ?? key,
                calories: days.reduce(.empty) { $0 + $1.calories }, appearances: Self.byDay(days),
                isEstimated: estimated.contains(key))
        }
        let ranking = NutrientContributions(
            combined.map { .init(id: $0.id, name: $0.name, amount: $0.calories) })
        let byID = Dictionary(uniqueKeysWithValues: combined.map { ($0.id, $0) })
        foods = ranking.ranked.compactMap { byID[$0.id] }
        self.gaps = gaps
        self.gapCount = gapCount
        unreportedDays = unreported
    }

    private static func key(_ name: String) -> String {
        name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    /// One appearance per day: a food listed twice on a day adds up.
    private static func byDay(_ items: [Appearance]) -> [Appearance] {
        Dictionary(grouping: items, by: \.date).map { date, sameDay in
            Appearance(
                date: date, calories: sameDay.reduce(.empty) { $0 + $1.calories },
                isPlanned: sameDay.allSatisfy(\.isPlanned))
        }
        .sorted { $0.date < $1.date }
    }
}

// MARK: - Nutrient trend

/// One nutrient across a run of days. Nothing is averaged that was not recorded: empty days, days
/// reviewed as incomplete, and days whose value is unknown are counted apart instead of read as zero.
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

    struct Average {
        /// The mean over `days`, keeping both ends and whether any of it is missing.
        let amount: MeasuredAmount
        let days: Int
        let unknownDays: Int
        let incompleteDays: Int
        let isEstimated: Bool
    }

    struct Week: Identifiable {
        var id: String { start }
        let start: String
        let average: Average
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

    var average: Average { Self.average(days) }

    /// Seven-day groups in the order the days arrive, each with its own average.
    func weeks(startingOn starts: [String]) -> [Week] {
        starts.map { start in
            let dates = Set(DiaryWeekMath.days(from: start))
            return Week(start: start, average: Self.average(days.filter { dates.contains($0.date) }))
        }
    }

    private static func average(_ days: [Day]) -> Average {
        let eaten = days.filter(\.hasEaten)
        let usable = eaten.filter { !$0.isReviewedIncomplete }
        let known = usable.filter { $0.actual.bounds != nil }
        let total = known.reduce(MeasuredAmount.empty) { $0 + $1.actual }
        return Average(
            amount: known.isEmpty
                ? (eaten.isEmpty ? .empty : .missing) : total.scaled(by: 1 / Double(known.count)),
            days: known.count, unknownDays: usable.count - known.count,
            incompleteDays: eaten.count - usable.count,
            isEstimated: known.contains(where: \.isEstimated))
    }
}

// MARK: - Calendar completeness

/// How complete one day's record is. A person's review outranks what the entries suggest.
enum DiaryDayRecord: Hashable {
    /// The day has not loaded, which says nothing about what is in it.
    case notLoaded
    case upcoming
    case empty
    /// Only plans: still ahead, or past and never confirmed.
    case planned
    /// Some eaten and some still planned.
    case partlyLogged
    case logged
    case reviewed(DayCompletenessReview)

    init(_ day: DiaryWeekDaySummary?, today: String) {
        guard let day else {
            self = .notLoaded
            return
        }
        if let review = day.review {
            self = .reviewed(review)
            return
        }
        switch day.status {
        case .empty: self = day.date > today ? .upcoming : .empty
        case .planned: self = .planned
        case .partial: self = .partlyLogged
        case .logged: self = .logged
        }
    }

    var label: String {
        switch self {
        case .notLoaded: "Not loaded"
        case .upcoming: "Upcoming"
        case .empty: "Nothing logged"
        case .planned: "Planned only"
        case .partlyLogged: "Partly logged"
        case .logged: "Logged"
        case .reviewed(.complete): "Reviewed complete"
        case .reviewed(.partial): "Reviewed as partial"
        case .reviewed(.fasting): "Fasting"
        case .reviewed(.untracked): "Untracked"
        case .reviewed(.unrecognized): "Reviewed"
        }
    }

    var icon: CubbyIcon? {
        switch self {
        case .notLoaded, .upcoming: nil
        case .empty: .emptySlot
        case .planned: .pending
        case .partlyLogged, .reviewed(.partial): .partial
        case .logged: .check
        case .reviewed(.complete): .verified
        case .reviewed(.fasting): .excluded
        case .reviewed(.untracked), .reviewed(.unrecognized): .unknown
        }
    }

    /// The day stands as a complete account of what was eaten.
    var isSettled: Bool {
        switch self {
        case .logged, .reviewed(.complete), .reviewed(.fasting): true
        default: false
        }
    }
}

/// Counts for a run of days up to today. Days ahead are never called incomplete.
struct DiaryCompleteness {
    let settled: Int
    /// Days up to today that are empty, only planned, partly logged, or reviewed as incomplete.
    let open: Int
    /// Days with food eaten whose calories are not fully known, whatever their record says.
    let calorieGaps: Int
    let notLoaded: Int

    init(dates: [String], days: [String: DiaryWeekDaySummary], today: String) {
        var settled = 0
        var open = 0
        var gaps = 0
        var notLoaded = 0
        for date in dates where date <= today {
            let day = days[date]
            let record = DiaryDayRecord(day, today: today)
            if record == .notLoaded {
                notLoaded += 1
            } else if record.isSettled {
                settled += 1
            } else {
                open += 1
            }
            if day?.hasCalorieGaps == true { gaps += 1 }
        }
        self.settled = settled
        self.open = open
        calorieGaps = gaps
        self.notLoaded = notLoaded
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
