import CubbyDesignSystem
import CubbyKit

/// One repeat request. A meal keeps its own identity; a day and a week are date ranges.
enum MealRepeat: Hashable, Sendable {
    case meal(id: String, onto: String)
    case day(String, onto: String)
    /// The seven days before `weekStart`, copied day for day onto that week.
    case lastWeek(from: String, to: String, onto: String)

    /// Nil only when `weekStart` is not a calendar date.
    static func lastWeek(onto weekStart: String) -> MealRepeat? {
        guard let from = NutritionFormat.shiftDay(weekStart, by: -7),
            let to = NutritionFormat.shiftDay(weekStart, by: -1)
        else { return nil }
        return .lastWeek(from: from, to: to, onto: weekStart)
    }

    var operation: String {
        switch self {
        case .meal: "meal.duplicate"
        case .day, .lastWeek: "meal.copyRange"
        }
    }

    var body: JSONValue {
        switch self {
        case .meal(let id, let target): .object(["mealId": .string(id), "date": .string(target)])
        case .day(let source, let target): Self.range(from: source, to: source, onto: target)
        case .lastWeek(let from, let to, let target): Self.range(from: from, to: to, onto: target)
        }
    }

    private static func range(from: String, to: String, onto target: String) -> JSONValue {
        .object(["from": .string(from), "to": .string(to), "targetFrom": .string(target)])
    }

    func copiedCount(in out: JSONValue) -> Int {
        switch self {
        case .meal: 1
        case .day, .lastWeek: Int(out["copied"]?.doubleValue ?? 0)
        }
    }

    func feedback(copied: Int) -> String {
        func label(_ day: String) -> String { DatePresentation.format(day: day, as: .monthDay) ?? day }
        let meals = "\(copied) \(copied == 1 ? "meal" : "meals")"
        return switch self {
        case .meal(_, let target): "Meal planned for \(label(target))."
        case .day where copied == 0: "No meals found on that day to copy."
        case .day(_, let target): "\(meals) planned for \(label(target))."
        case .lastWeek where copied == 0: "No meals found last week to copy."
        case .lastWeek(_, _, let target): "\(meals) planned for the week of \(label(target))."
        }
    }
}
