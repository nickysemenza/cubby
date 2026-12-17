import CubbyDesignSystem
import CubbyKit
import Foundation

/// A food amount as the diary edits it (`MealFoodAmount` is decode-only).
struct DiaryAmount: Hashable, Sendable {
    var value: Double
    var unit: String

    var label: String { ValueFormat.amount(unit: unit, value: value) }

    var json: JSONValue {
        .object(["value": .number(value), "unit": .string(unit)])
    }
}

/// One day in the diary week strip for the person being viewed (`diary.week`).
struct DiaryWeekDaySummary: Identifiable, Hashable, Sendable {
    enum Status: Hashable, Sendable {
        case empty
        case planned
        case logged
        case partial
    }

    var id: String { date }
    let date: String
    let status: Status
    let entries: Int
    let eaten: Int
    let planned: Int
    let skipped: Int
    /// Logged plus assumed-eaten food. Empty, not missing, when nothing is eaten.
    let actual: MacroRollup
    /// Eaten plus planned food.
    let projected: MacroRollup
    let review: DayCompletenessReview?
    let reviewNote: String?
    /// The target active on that day, when the person has one.
    let target: NutritionBudgetTarget?
    /// The day's largest calorie sources and gaps. Nil when the server sent none.
    let contributors: DiaryDayCalorieContributors?
    var nutrients: [DiaryDayNutrient] = []

    var eatenCalories: MeasuredAmount { actual.calories }
    var projectedCalories: MeasuredAmount { projected.calories }
    var hasEstimates: Bool { actual.hasEstimates || projected.hasEstimates }
    var targetKcal: Double? { target?.calories }

    /// `true` when the stored review says the day is not a complete record.
    var isReviewedIncomplete: Bool {
        guard let review else { return false }
        return review != .complete
    }
}

/// A `meal.saveFoods` entry before its meal is known, with an editable amount.
struct DiaryLogDraft: Identifiable, Hashable, Sendable {
    typealias Assignment = (personID: String, amount: (value: Double, unit: String)?, scale: Double)

    enum Source: Hashable, Sendable {
        case product(id: String)
        case ingredient(id: String)
        case manual(nutrients: [String: Double])

        var usesConfirmedHistory: Bool {
            if case .product = self { return true }
            return false
        }

        var historySubject: DiaryHistorySubjectInput? {
            switch self {
            case .product(let id): .product(.init(productId: ProductCode(rawValue: id)))
            case .ingredient(let id): .ingredient(.init(ingredientId: id))
            case .manual: nil
            }
        }
    }

    let id: String
    var name: String
    var source: Source
    var personID: String
    var amount: DiaryAmount?
    var isEstimate: Bool
    var fdcID: Int?
    var portionDescription: String?

    var icon: CubbyIcon {
        switch source {
        case .product: .product
        case .ingredient: .ingredient
        case .manual: .calories
        }
    }

    var markKey: DiaryFoodMarkKey? {
        switch source {
        case .product(let id): DiaryFoodMarkKey(entity: .product, id: id)
        case .ingredient(let id): DiaryFoodMarkKey(entity: .ingredient, id: id)
        case .manual: nil
        }
    }

    /// Whether the server can save it: catalog foods need an amount.
    var isComplete: Bool {
        switch source {
        case .product, .ingredient:
            guard let amount else { return false }
            return amount.value.isFinite && amount.value > 0 && !amount.unit.isEmpty
        case .manual(let nutrients):
            return fdcID != nil
                ? amount.map { $0.value.isFinite && $0.value > 0 && ["g", "ml"].contains($0.unit) } ?? false
                : !nutrients.isEmpty
        }
    }

    /// A serving for the chosen meal. Manual nutrients scale with an edited amount.
    func entry(
        originalAmount: DiaryAmount? = nil, manualScale: Double = 1, editingID: String? = nil
    ) -> JSONValue {
        var body: [String: JSONValue] = [
            "amount": .null,
            "ledgerPartyId": .string(personID),
            "sourceKind": .string(sourceKind),
            "isEstimate": .bool(isEstimate),
        ]
        if let editingID { body["id"] = .string(editingID) }
        switch source {
        case .product(let id):
            body["productId"] = .string(id)
        case .ingredient(let id):
            body["ingredientId"] = .string(id)
        case .manual(let nutrients):
            if let fdcID {
                body["fdcId"] = .number(Double(fdcID))
                if let portionDescription { body["portionDescription"] = .string(portionDescription) }
                break
            }
            body["name"] = .string(name)
            let factor = Self.scale(from: originalAmount, to: amount) ?? manualScale
            var scaled: [String: JSONValue] = [:]
            for (key, value) in nutrients {
                scaled[key] = .number((max(0, value * factor) * 10).rounded() / 10)
            }
            body["nutrients"] = .object(scaled)
        }
        if let amount { body["amount"] = amount.json }
        return .object(body)
    }

    var sourceKind: String {
        switch source {
        case .product: "product"
        case .ingredient: "ingredient"
        case .manual: fdcID == nil ? "manual" : "usda"
        }
    }

    private static func scale(from original: DiaryAmount?, to edited: DiaryAmount?) -> Double? {
        guard let original, let edited, original.unit == edited.unit, original.value > 0 else { return nil }
        return edited.value / original.value
    }

    func entries(for assignments: [Assignment], editingID: String? = nil) throws -> [JSONValue] {
        try assignments.map { assignment in
            var portion = self
            portion.personID = assignment.personID
            portion.amount = assignment.amount.map { DiaryAmount(value: $0.value, unit: $0.unit) }
            guard portion.isComplete else { throw IncompletePortion() }
            return portion.entry(
                originalAmount: amount, manualScale: assignment.scale,
                editingID: assignments.count == 1 ? editingID : nil)
        }
    }

    private struct IncompletePortion: LocalizedError {
        var errorDescription: String? { "Enter a valid portion for this food." }
    }

    /// The draft that re-logs a diary food as it was, or `nil` for recipe portions.
    init?(food: MealNutritionFood, personID: String) {
        let amount = food.amount.map { DiaryAmount(value: $0.value, unit: $0.unit) }
        switch food {
        case .product(let p):
            self.init(
                id: food.diaryKey(personID: personID), name: p.name,
                source: .product(id: p.productId.rawValue), personID: personID,
                amount: amount ?? DiaryAmount(value: 1, unit: "serving"), isEstimate: p.isEstimate)
        case .ingredient(let i):
            self.init(
                id: food.diaryKey(personID: personID), name: i.name, source: .ingredient(id: i.ingredientId),
                personID: personID, amount: amount ?? DiaryAmount(value: 1, unit: "serving"),
                isEstimate: i.isEstimate)
        case .manual(let m):
            self.init(
                id: food.diaryKey(personID: personID), name: m.name, source: .manual(nutrients: m.nutrients),
                personID: personID, amount: amount, isEstimate: m.isEstimate,
                fdcID: (m.nutritionProvenance.valueIfPresent ?? nil)?.usda?.fdcId ?? m.usda?.food.fdcId,
                portionDescription: m.usda?.portionDescription)
        case .recipe, .unrecognized:
            return nil
        }
    }

    init(
        id: String, name: String, source: Source, personID: String, amount: DiaryAmount?,
        isEstimate: Bool, fdcID: Int? = nil, portionDescription: String? = nil
    ) {
        self.id = id
        self.name = name
        self.source = source
        self.personID = personID
        self.amount = amount
        self.isEstimate = isEstimate
        self.fdcID = fdcID
        self.portionDescription = portionDescription
    }
}

/// A personalized food for one person's meal slot (`diary.suggestions`).
struct DiaryFoodSuggestionItem: Identifiable, Hashable, Sendable {
    enum Reason: Hashable, Sendable {
        case frequent
        case recent
    }

    var id: String { key }
    let key: String
    let name: String
    let reason: Reason
    let usualAmount: DiaryAmount?
    let timesLogged: Int
    let timesInMealType: Int
    let lastLoggedOn: String
    let onHand: Bool?
    let stockEntries: Int?
    let draft: DiaryLogDraft

    var detail: String {
        var parts: [String] = []
        if draft.source.historySubject == nil, let usualAmount {
            parts.append("Usually \(usualAmount.label)")
        }
        if timesInMealType > 1 {
            parts.append("\(timesInMealType)× here")
        } else if timesLogged > 1 {
            parts.append("\(timesLogged)× logged")
        } else if let last = DatePresentation.format(day: lastLoggedOn, as: .weekdayMonthDay) {
            parts.append("Last \(last)")
        }
        return parts.joined(separator: " · ")
    }
}

/// Foods a person repeatedly eats together in one slot (`diary.suggestions` combinations).
struct DiaryCombinationItem: Identifiable, Hashable, Sendable {
    var id: String { key }
    let key: String
    let name: String
    let timesLogged: Int
    let lastLoggedOn: String
    let drafts: [DiaryLogDraft]
}

struct DiaryFoodMarkKey: Hashable, Sendable {
    let entity: EntityKey
    let id: String
}

/// A food's cover or emoji for the diary's leading thumbnail.
struct DiaryFoodMark: Hashable, Sendable {
    let imageURL: URL?
    let emoji: String?
}

extension MealNutritionFood {
    /// Record whose cover and emoji label this diary row.
    var markKey: DiaryFoodMarkKey? {
        switch self {
        case .product(let p): DiaryFoodMarkKey(entity: .product, id: p.productId.rawValue)
        case .ingredient(let i): DiaryFoodMarkKey(entity: .ingredient, id: i.ingredientId)
        case .recipe(let r): DiaryFoodMarkKey(entity: .recipe, id: r.recipeId)
        case .manual, .unrecognized: nil
        }
    }

    var diaryIcon: CubbyIcon {
        switch self {
        case .product: .product
        case .ingredient: .ingredient
        case .recipe: .recipe
        case .manual: .calories
        case .unrecognized: .food
        }
    }

    /// Direct food entry ID, or `nil` for recipe portions.
    var foodEntryID: String? {
        switch self {
        case .product(let p): p.id
        case .ingredient(let i): i.id
        case .manual(let m): m.id
        case .recipe, .unrecognized: nil
        }
    }

    /// Stable identity of one diary line for one person (selection, list identity).
    func diaryKey(personID: String) -> String {
        switch self {
        case .product(let p): "food:\(p.id)"
        case .ingredient(let i): "food:\(i.id)"
        case .manual(let m): "food:\(m.id)"
        case .recipe(let r): "portion:\(r.mealRecipeId):\(r.meal.id):\(personID)"
        case .unrecognized: "unknown:\(personID):\(name)"
        }
    }
}

/// A diary line together with the person it belongs to.
struct DiaryEntrySelection: Identifiable, Hashable {
    var id: String { food.diaryKey(personID: personID) }
    let food: MealNutritionFood
    let personID: String
}

enum DiaryWeekMath {
    /// First day of the week holding `day` for the viewer's calendar, in the household time zone.
    static func weekStart(for day: String, firstWeekday: Int = Calendar.current.firstWeekday) -> String? {
        guard let date = HouseholdDay.date(from: day) else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = HouseholdDay.timeZone
        calendar.firstWeekday = firstWeekday
        let weekday = calendar.component(.weekday, from: date)
        let offset = (weekday - firstWeekday + 7) % 7
        return NutritionFormat.shiftDay(day, by: -offset)
    }

    static func days(from start: String) -> [String] {
        (0..<7).compactMap { NutritionFormat.shiftDay(start, by: $0) }
    }
}
