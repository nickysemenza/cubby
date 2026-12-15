import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

package enum NutritionEntryState: String, Hashable, Sendable, CaseIterable {
    case logged
    case planned
    case assumed
    case skipped

    package var label: String {
        switch self {
        case .logged: "Logged"
        case .planned: "Planned"
        case .assumed: "Assumed"
        case .skipped: "Skipped"
        }
    }

    package var countsAsConsumed: Bool {
        self == .logged || self == .assumed
    }

    package var countsAsProjected: Bool {
        self != .skipped
    }

    package var pillTone: StatusPill.Tone {
        switch self {
        case .logged: .positive
        case .planned: .neutral
        case .assumed: .warning
        case .skipped: .neutral
        }
    }

    package var icon: CubbyIcon {
        switch self {
        case .logged: .check
        case .planned: .pending
        case .assumed: .inProgress
        case .skipped: .excluded
        }
    }
}

/// Eating occasions in canonical household clock order (`packages/schemas/src/meal-classification.ts`).
package enum DiaryMealSlot: String, CaseIterable, Identifiable, Hashable, Sendable {
    case breakfast
    case brunch
    case lunch
    case snack
    case dinner
    case dessert
    case unslotted

    package var id: String { rawValue }

    /// The four everyday diary sections always shown so logging takes one tap.
    static let primarySlots: [DiaryMealSlot] = [.breakfast, .lunch, .snack, .dinner]

    package var title: String {
        switch self {
        case .breakfast: "Breakfast"
        case .brunch: "Brunch"
        case .lunch: "Lunch"
        case .snack: "Snack"
        case .dinner: "Dinner"
        case .dessert: "Dessert"
        case .unslotted: "Other meals"
        }
    }

    package var icon: CubbyIcon {
        switch self {
        case .breakfast: .breakfast
        case .brunch: .brunch
        case .lunch: .lunch
        case .snack: .snack
        case .dinner: .dinner
        case .dessert: .dessert
        case .unslotted: .meal
        }
    }

    /// Canonical wall-clock start in minutes from household midnight (`MEAL_TYPE_START_MINUTES`).
    package var startMinutes: Int? {
        switch self {
        case .breakfast: 9 * 60
        case .brunch: 11 * 60
        case .lunch: 12 * 60
        case .snack: 15 * 60
        case .dinner: 19 * 60
        case .dessert: 20 * 60
        case .unslotted: nil
        }
    }

    /// `mealType` wire value when creating a new `Meal` record (`nil` for unslotted).
    package var wireMealType: String? {
        self == .unslotted ? nil : rawValue
    }

    static func from(mealType: String?) -> DiaryMealSlot {
        guard let mealType else { return .unslotted }
        return DiaryMealSlot(rawValue: mealType.lowercased()) ?? .unslotted
    }

    static func from(meal: NutritionMeal) -> DiaryMealSlot {
        let mealType = FieldEnvelope(meal.fields.mealType)?.effectiveValue?.stringValue
        return from(mealType: mealType)
    }

    /// Picks the most natural slot for "now" in the household time zone.
    static func defaultForCurrentTime(now: Date = .now) -> DiaryMealSlot {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = HouseholdDay.timeZone
        let hour = calendar.component(.hour, from: now)
        switch hour {
        case 0..<11: return .breakfast
        case 11..<15: return .lunch
        case 15..<18: return .snack
        default: return .dinner
        }
    }
}

extension MealNutritionFood {
    var diaryState: NutritionEntryState {
        switch intakeState {
        case .logged: .logged
        case .planned: .planned
        case .assumedEaten: .assumed
        case .skipped, .unrecognized: .skipped
        }
    }
}

// MARK: - Daily Targets & Budget Progress

package struct NutritionBudgetTarget: Codable, Hashable, Sendable {
    package var calories: Double
    package var protein: Double
    package var carbs: Double
    package var fat: Double
    package var fiber: Double?
    package init(
        calories: Double,
        protein: Double,
        carbs: Double,
        fat: Double,
        fiber: Double? = nil
    ) {
        self.calories = calories
        self.protein = protein
        self.carbs = carbs
        self.fat = fat
        self.fiber = fiber
    }
}

struct MacroRollup: Hashable, Sendable {
    var calories: Double = 0
    var protein: Double = 0
    var carbs: Double = 0
    var fat: Double = 0
    var fiber: Double = 0
    var hasKnownCalories = false
    var hasKnownProtein = false
    var hasKnownCarbs = false
    var hasKnownFat = false
    var hasKnownFiber = false
    var hasPartial = false
    var partialCalories = false
    var hasUnavailable = false
    var hasEstimates = false
    var entryCount = 0

    mutating func add(food: MealNutritionFood) {
        entryCount += 1
        if food.isEstimate { hasEstimates = true }
        guard let totals = food.totals else {
            hasUnavailable = true
            return
        }
        add(totals: totals)
    }

    mutating func add(totals: MealTotals) {
        if case .partial = totals.macros.calories { partialCalories = true }
        Self.accumulate(
            estimate: totals.macros.calories, into: &calories, known: &hasKnownCalories,
            hasPartial: &hasPartial, hasUnavailable: &hasUnavailable)
        Self.accumulate(
            estimate: totals.macros.protein, into: &protein, known: &hasKnownProtein,
            hasPartial: &hasPartial, hasUnavailable: &hasUnavailable)
        Self.accumulate(
            estimate: totals.macros.carbs, into: &carbs, known: &hasKnownCarbs,
            hasPartial: &hasPartial, hasUnavailable: &hasUnavailable)
        Self.accumulate(
            estimate: totals.macros.fat, into: &fat, known: &hasKnownFat,
            hasPartial: &hasPartial, hasUnavailable: &hasUnavailable)
        if let fiberEstimate = totals.nutrition["fiber"] {
            Self.accumulate(
                estimate: fiberEstimate, into: &fiber, known: &hasKnownFiber,
                hasPartial: &hasPartial, hasUnavailable: &hasUnavailable)
        }
    }

    mutating func addKnown(calories: Double, protein: Double, carbs: Double, fat: Double, fiber: Double = 0) {
        self.calories += calories
        self.protein += protein
        self.carbs += carbs
        self.fat += fat
        self.fiber += fiber
        hasKnownCalories = true
        hasKnownProtein = true
        hasKnownCarbs = true
        hasKnownFat = true
        if fiber > 0 { hasKnownFiber = true }
        entryCount += 1
    }

    private static func accumulate(
        estimate: MeasureEstimate,
        into sum: inout Double,
        known: inout Bool,
        hasPartial: inout Bool,
        hasUnavailable: inout Bool
    ) {
        switch estimate {
        case .complete(let v):
            sum += v.lower
            known = true
        case .partial(let v):
            sum += v.lower
            known = true
            hasPartial = true
        case .unavailable, .pending, .unrecognized:
            hasUnavailable = true
        }
    }

    var calorieLabel: String {
        guard hasKnownCalories else { return "—" }
        return "\(NutritionFormat.kcal(calories)) kcal"
    }

    var macroLabel: String {
        func grams(_ value: Double, known: Bool) -> String {
            known ? "\(NutritionFormat.grams(value))g" : "—"
        }
        let p = grams(protein, known: hasKnownProtein)
        let c = grams(carbs, known: hasKnownCarbs)
        let f = grams(fat, known: hasKnownFat)
        return "P \(p) · C \(c) · F \(f)"
    }
}

/// Complete day progress for one person: consumed vs projected (including planned) vs remaining.
struct NutritionDayProgress: Sendable {
    let personID: String
    let personName: String
    let consumed: MacroRollup
    let plannedOnly: MacroRollup
    let projected: MacroRollup
    let target: NutritionBudgetTarget?
    let loggedCount: Int
    let assumedCount: Int
    let plannedCount: Int
    let skippedCount: Int
    let hasEstimates: Bool
    let hasMissingNutrients: Bool

    var hasPlannedItems: Bool { plannedCount > 0 }

    /// Remaining calories after consumed + assumed foods (`nil` if no target).
    var remainingCalories: Double? {
        guard let target, consumed.entryCount == 0 || consumed.hasKnownCalories else { return nil }
        return target.calories - consumed.calories
    }

    /// Remaining calories after all planned items are included (`nil` if no target).
    var projectedRemainingCalories: Double? {
        guard let target, projected.entryCount == 0 || projected.hasKnownCalories else { return nil }
        return target.calories - projected.calories
    }

    static func compute(
        personID: String,
        personName: String,
        person: MealNutritionPerson?,
        target: NutritionBudgetTarget?
    ) -> NutritionDayProgress {
        guard let person else {
            return NutritionDayProgress(
                personID: personID, personName: personName,
                consumed: MacroRollup(), plannedOnly: MacroRollup(), projected: MacroRollup(),
                target: target, loggedCount: 0, assumedCount: 0, plannedCount: 0, skippedCount: 0,
                hasEstimates: false, hasMissingNutrients: false)
        }

        var consumed = MacroRollup()
        var plannedOnly = MacroRollup()
        var projected = MacroRollup()
        var loggedCount = 0
        var assumedCount = 0
        var plannedCount = 0
        var skippedCount = 0

        for food in person.foods {
            switch food.diaryState {
            case .logged:
                loggedCount += 1
            case .assumed:
                assumedCount += 1
            case .planned:
                plannedCount += 1
                plannedOnly.add(food: food)
            case .skipped:
                skippedCount += 1
            }
        }

        // Server totals already exclude skipped entries and resolve the household meal clock.
        consumed.entryCount = loggedCount + assumedCount
        projected.entryCount = consumed.entryCount + plannedCount
        if consumed.entryCount > 0 {
            consumed.add(totals: person.totals)
            consumed.hasEstimates = person.hasEstimates
        }
        if projected.entryCount > 0 {
            projected.add(totals: person.projectedTotals)
            projected.hasEstimates = person.projectedHasEstimates
        }
        let hasMissing = projected.hasPartial || projected.hasUnavailable
        return NutritionDayProgress(
            personID: personID, personName: personName,
            consumed: consumed, plannedOnly: plannedOnly, projected: projected,
            target: target, loggedCount: loggedCount, assumedCount: assumedCount,
            plannedCount: plannedCount, skippedCount: skippedCount,
            hasEstimates: person.hasEstimates || projected.hasEstimates,
            hasMissingNutrients: hasMissing)
    }
}

/// Live preview of how adding/changing a food or shared portion affects one household member.
struct BudgetImpactPreview: Identifiable, Sendable {
    var id: String { personID }
    let personID: String
    let personName: String
    let deltaCalories: Double
    let deltaProtein: Double
    let deltaCarbs: Double
    let deltaFat: Double
    let resultingCalories: Double
    let resultingProtein: Double
    let target: NutritionBudgetTarget?

    var remainingCaloriesAfter: Double? {
        target.map { $0.calories - resultingCalories }
    }

    var remainingProteinAfter: Double? {
        target.flatMap { $0.protein > 0 ? $0.protein - resultingProtein : nil }
    }
}

// MARK: - People, Recent/Frequent, and Leftover Candidates

package struct NutritionPersonOption: Identifiable, Hashable, Sendable {
    package let id: String
    package let name: String
}

struct RecentFrequentFood: Identifiable, Hashable, Sendable {
    enum Source: Hashable, Sendable {
        case product(id: String)
        case ingredient(id: String)
        case manual(nutrients: [String: Double])
    }

    let id: String
    let name: String
    let source: Source
    var fdcID: Int? = nil
    let lastAmount: (value: Double, unit: String)?
    let lastEaterID: String?
    let count: Int
    let lastDate: String
    let isEstimate: Bool

    static func == (lhs: RecentFrequentFood, rhs: RecentFrequentFood) -> Bool {
        lhs.id == rhs.id && lhs.count == rhs.count && lhs.lastDate == rhs.lastDate
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(id)
        hasher.combine(count)
        hasher.combine(lastDate)
    }

    var amountLabel: String {
        if let amount = lastAmount {
            return ValueFormat.amount(unit: amount.unit, value: amount.value)
        }
        return "Entered macros"
    }

    var sourceLabel: String {
        switch source {
        case .product: "Product"
        case .ingredient: "Ingredient"
        case .manual: "Quick entry"
        }
    }

    var icon: CubbyIcon {
        switch source {
        case .product: .product
        case .ingredient: .ingredient
        case .manual: .calories
        }
    }
}

/// An open (non-closed) cooked recipe occurrence from today or recent days, used for both
/// shared recipe portioning and adding leftovers onto today's diary.
struct RecipePreparationCandidate: Identifiable, Hashable, Sendable {
    var id: String { mealRecipeID }
    let mealRecipeID: String
    let sourceMealID: String
    let sourceMealDate: String
    let sourceMealName: String
    let recipeID: String
    let recipeName: String
    let scale: Double
    let recipeServings: Double?
    let actualYieldGrams: Int?
    let estimatedYieldGrams: Int?
    let sharedGrams: Int
    let isClosed: Bool
    let batchCalories: Double?
    let batchProtein: Double?
    let batchCarbs: Double?
    let batchFat: Double?
    let caloriesIsPartial: Bool

    /// Best known total cooked batch weight in grams.
    var effectiveYieldGrams: Double? {
        if let actual = actualYieldGrams, actual > 0 { return Double(actual) }
        if let estimated = estimatedYieldGrams, estimated > 0 { return Double(estimated) }
        return nil
    }

    /// Computes proportional macros for a given portion in grams or servings.
    func macros(for value: Double, unit: String, overrideYieldGrams: Double? = nil)
        -> (calories: Double, protein: Double, carbs: Double, fat: Double)?
    {
        guard value > 0, let batchCalories else { return nil }
        let normalizedUnit = unit.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let share: Double?
        if normalizedUnit == "g" || normalizedUnit == "gram" || normalizedUnit == "grams" {
            let yield = overrideYieldGrams ?? effectiveYieldGrams
            share = yield.flatMap { $0 > 0 ? value / $0 : nil }
        } else if normalizedUnit == "oz" {
            let yield = overrideYieldGrams ?? effectiveYieldGrams
            share = yield.flatMap { $0 > 0 ? (value * 28.349523125) / $0 : nil }
        } else if normalizedUnit == "serving" || normalizedUnit == "servings" || normalizedUnit == "portion"
            || normalizedUnit == "portions"
        {
            let totalServings = recipeServings.map { $0 * scale }
            share = totalServings.flatMap { $0 > 0 ? value / $0 : nil }
        } else if normalizedUnit == "batch" {
            share = value
        } else {
            share = nil
        }
        guard let share, share.isFinite else { return nil }
        return (
            calories: batchCalories * share,
            protein: (batchProtein ?? 0) * share,
            carbs: (batchCarbs ?? 0) * share,
            fat: (batchFat ?? 0) * share
        )
    }
}

/// Extracts `RecentFrequentFood` and `RecipePreparationCandidate` records from `EntityCatalog[.meal]` rows.
enum MealHistoryExtractor {
    static func recentAndFrequentFoods(from mealRows: [EntityRow]) -> [RecentFrequentFood] {
        struct Accumulator {
            var name: String
            var source: RecentFrequentFood.Source
            var fdcID: Int?
            var lastAmount: (value: Double, unit: String)?
            var lastEaterID: String?
            var count: Int
            var lastDate: String
            var isEstimate: Bool
        }

        var buckets: [String: Accumulator] = [:]
        for row in mealRows {
            let mealDate = row.raw.recordValue("date")?.stringValue ?? ""
            for entry in row.raw["foodEntries"]?.arrayValue ?? [] {
                guard let kind = entry["sourceKind"]?.stringValue else { continue }
                let name = entry["name"]?.stringValue ?? "Food"
                let eaterID =
                    entry["ledgerPartyId"]?.stringValue ?? entry["eater"]?["id"]?.stringValue
                let isEstimate = entry["isEstimate"]?.boolValue ?? false
                let parsedAmount: (value: Double, unit: String)? = entry["amount"].flatMap { amt in
                    guard let value = amt["value"]?.doubleValue,
                        let unit = amt["unit"]?.stringValue, !unit.isEmpty
                    else { return nil }
                    return (value, unit)
                }

                let fdcID =
                    (entry["usda"]?["fdcId"]?.doubleValue
                    ?? entry["nutrients"]?["usda"]?["food"]?["fdcId"]?.doubleValue)
                    .flatMap { Int(exactly: $0) }.flatMap { $0 > 0 ? $0 : nil }
                let key: String
                let source: RecentFrequentFood.Source
                switch kind {
                case "product":
                    guard let productID = entry["productId"]?.stringValue else { continue }
                    key = "product:\(productID)"
                    source = .product(id: productID)
                case "ingredient":
                    guard let ingredientID = entry["ingredientId"]?.stringValue else { continue }
                    key = "ingredient:\(ingredientID)"
                    source = .ingredient(id: ingredientID)
                case "manual":
                    var nutrients: [String: Double] = [:]
                    if let obj = entry["nutrients"]?.objectValue {
                        for (k, v) in obj {
                            if let num = v.doubleValue { nutrients[k] = num }
                        }
                    }
                    guard !nutrients.isEmpty || fdcID != nil else { continue }
                    key = fdcID.map { "usda:\($0)" } ?? "manual:\(name.lowercased())"
                    source = .manual(nutrients: nutrients)
                default:
                    continue
                }

                if var existing = buckets[key] {
                    existing.count += 1
                    if mealDate >= existing.lastDate {
                        existing.lastDate = mealDate
                        existing.name = name
                        existing.lastAmount = parsedAmount
                        existing.lastEaterID = eaterID
                        existing.isEstimate = isEstimate
                        existing.fdcID = fdcID
                        if case .manual = source { existing.source = source }
                    }
                    buckets[key] = existing
                } else {
                    buckets[key] = Accumulator(
                        name: name, source: source, fdcID: fdcID, lastAmount: parsedAmount,
                        lastEaterID: eaterID, count: 1, lastDate: mealDate, isEstimate: isEstimate)
                }
            }
        }

        return buckets.map { key, acc in
            RecentFrequentFood(
                id: key, name: acc.name, source: acc.source, fdcID: acc.fdcID, lastAmount: acc.lastAmount,
                lastEaterID: acc.lastEaterID, count: acc.count, lastDate: acc.lastDate,
                isEstimate: acc.isEstimate)
        }
        .sorted { lhs, rhs in
            if lhs.count != rhs.count { return lhs.count > rhs.count }
            if lhs.lastDate != rhs.lastDate { return lhs.lastDate > rhs.lastDate }
            return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
        }
    }

    static func recipePreparations(from mealRows: [EntityRow], includeClosed: Bool = false)
        -> [RecipePreparationCandidate]
    {
        var results: [RecipePreparationCandidate] = []
        for row in mealRows {
            let mealDate = row.raw.recordValue("date")?.stringValue ?? ""
            let mealName =
                row.raw.recordValue("name")?.stringValue
                ?? row.raw.recordValue("mealType")?.stringValue?.capitalized
                ?? row.title
            for item in row.raw["recipes"]?.arrayValue ?? [] {
                guard let mealRecipeID = item["id"]?.stringValue,
                    let recipeID = item["recipeId"]?.stringValue ?? item["recipe"]?["id"]?.stringValue
                else { continue }
                let closedAt = item["closedAt"]?.stringValue
                let isClosed = closedAt != nil && !(closedAt?.isEmpty ?? true)
                if isClosed && !includeClosed { continue }
                let recipeName = item["recipe"]?["name"]?.stringValue ?? recipeID
                let scale = item["scale"]?.doubleValue ?? 1
                let servings = item["recipe"]?["servings"]?.doubleValue
                let actualYield = item["actualYieldGrams"]?.doubleValue.map { Int($0.rounded()) }
                let estimatedYield = item["estimatedYieldGrams"]?.doubleValue.map { Int($0.rounded()) }
                let sharedGrams = item["sharedGrams"]?.doubleValue.map { Int($0.rounded()) } ?? 0
                let macros = item["scaledTotals"]?["macros"]
                let kcalEst = macros?["calories"]
                let kcalVal = kcalEst?["lower"]?.doubleValue
                let kcalPartial = kcalEst?["status"]?.stringValue == "partial"
                let proteinVal = macros?["protein"]?["lower"]?.doubleValue
                let carbsVal = macros?["carbs"]?["lower"]?.doubleValue
                let fatVal = macros?["fat"]?["lower"]?.doubleValue
                results.append(
                    RecipePreparationCandidate(
                        mealRecipeID: mealRecipeID, sourceMealID: row.id,
                        sourceMealDate: mealDate, sourceMealName: mealName,
                        recipeID: recipeID, recipeName: recipeName, scale: scale,
                        recipeServings: servings, actualYieldGrams: actualYield,
                        estimatedYieldGrams: estimatedYield, sharedGrams: sharedGrams,
                        isClosed: isClosed, batchCalories: kcalVal, batchProtein: proteinVal,
                        batchCarbs: carbsVal, batchFat: fatVal, caloriesIsPartial: kcalPartial))
            }
        }
        return results.sorted { lhs, rhs in
            if lhs.sourceMealDate != rhs.sourceMealDate {
                return lhs.sourceMealDate > rhs.sourceMealDate
            }
            return lhs.recipeName.localizedCaseInsensitiveCompare(rhs.recipeName) == .orderedAscending
        }
    }
}

// MARK: - 22-Nutrient Catalog (mirrors packages/usda/src/nutrient-codes.ts)

struct NutrientCatalogItem: Identifiable, Hashable, Sendable {
    enum Group: String, CaseIterable, Identifiable, Sendable {
        case macros = "Macros & Fiber"
        case minerals = "Minerals"
        case vitamins = "Vitamins"
        case fats = "Fats & Cholesterol"

        var id: String { rawValue }
    }

    var id: String { key }
    let key: String
    let label: String
    let unit: String
    let dailyValue: Double?
    let group: Group
    let isCalories: Bool

    static let all: [NutrientCatalogItem] = [
        .init(
            key: "kcal", label: "Calories", unit: "kcal", dailyValue: nil, group: .macros, isCalories: true),
        .init(key: "protein", label: "Protein", unit: "g", dailyValue: 50, group: .macros, isCalories: false),
        .init(
            key: "carbs", label: "Carbohydrates", unit: "g", dailyValue: 275, group: .macros,
            isCalories: false),
        .init(key: "fat", label: "Total Fat", unit: "g", dailyValue: 78, group: .macros, isCalories: false),
        .init(key: "fiber", label: "Fiber", unit: "g", dailyValue: 28, group: .macros, isCalories: false),

        .init(
            key: "sodium", label: "Sodium", unit: "mg", dailyValue: 2300, group: .minerals, isCalories: false),
        .init(
            key: "potassium", label: "Potassium", unit: "mg", dailyValue: 4700, group: .minerals,
            isCalories: false),
        .init(
            key: "calcium", label: "Calcium", unit: "mg", dailyValue: 1300, group: .minerals,
            isCalories: false),
        .init(key: "iron", label: "Iron", unit: "mg", dailyValue: 18, group: .minerals, isCalories: false),
        .init(
            key: "magnesium", label: "Magnesium", unit: "mg", dailyValue: 420, group: .minerals,
            isCalories: false),
        .init(key: "zinc", label: "Zinc", unit: "mg", dailyValue: 11, group: .minerals, isCalories: false),
        .init(
            key: "selenium", label: "Selenium", unit: "µg", dailyValue: 55, group: .minerals,
            isCalories: false),

        .init(
            key: "vitamin_a", label: "Vitamin A", unit: "µg", dailyValue: 900, group: .vitamins,
            isCalories: false),
        .init(
            key: "vitamin_c", label: "Vitamin C", unit: "mg", dailyValue: 90, group: .vitamins,
            isCalories: false),
        .init(
            key: "vitamin_d", label: "Vitamin D", unit: "µg", dailyValue: 20, group: .vitamins,
            isCalories: false),
        .init(
            key: "vitamin_e", label: "Vitamin E", unit: "mg", dailyValue: 15, group: .vitamins,
            isCalories: false),
        .init(
            key: "vitamin_k", label: "Vitamin K", unit: "µg", dailyValue: 120, group: .vitamins,
            isCalories: false),
        .init(
            key: "vitamin_b6", label: "Vitamin B6", unit: "mg", dailyValue: 1.7, group: .vitamins,
            isCalories: false),
        .init(
            key: "vitamin_b12", label: "Vitamin B12", unit: "µg", dailyValue: 2.4, group: .vitamins,
            isCalories: false),
        .init(
            key: "folate", label: "Folate", unit: "µg", dailyValue: 400, group: .vitamins, isCalories: false),

        .init(
            key: "saturated_fat", label: "Saturated Fat", unit: "g", dailyValue: 20, group: .fats,
            isCalories: false),
        .init(
            key: "cholesterol", label: "Cholesterol", unit: "mg", dailyValue: 300, group: .fats,
            isCalories: false),
    ]
}

// MARK: - Formatting Helpers

enum NutritionFormat {
    static func kcal(_ value: Double) -> String {
        ValueFormat.count(value.rounded())
    }

    static func grams(_ value: Double) -> String {
        ValueFormat.count(value, maxFractionDigits: value < 10 ? 1 : 0)
    }

    static func signedDelta(_ value: Double, unit: String, calories: Bool = false) -> String {
        let absValue = abs(value)
        let formatted = calories ? kcal(absValue) : grams(absValue)
        if absValue < 0.5 { return "0 \(unit)" }
        return value >= 0 ? "\(formatted) \(unit) left" : "\(formatted) \(unit) over"
    }

    static func shiftDay(_ day: String, by offset: Int) -> String? {
        guard let date = HouseholdDay.date(from: day) else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = HouseholdDay.timeZone
        guard let moved = calendar.date(byAdding: .day, value: offset, to: date) else { return nil }
        return HouseholdDay.string(for: moved)
    }
}
