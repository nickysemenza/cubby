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

/// The nutrients the diary budgets, each with its own unit, target and reading of success.
enum DiaryNutrient: CaseIterable, Identifiable {
    case calories
    case protein
    case carbs
    case fat
    case fiber

    var id: Self { self }

    var icon: CubbyIcon {
        switch self {
        case .calories: .calories
        case .protein: .protein
        case .carbs: .carbs
        case .fat: .fat
        case .fiber: .fiber
        }
    }

    var label: String {
        switch self {
        case .calories: "Calories"
        case .protein: "Protein"
        case .carbs: "Carbs"
        case .fat: "Fat"
        case .fiber: "Fiber"
        }
    }

    /// The one-letter mark used in dense rows; spoken text always uses `label`.
    var initial: String { String(label.prefix(1)) }
    var style: MeasureStyle { self == .calories ? .calories : .grams }

    /// Nil when the person has no target for this nutrient (stored as zero).
    func goal(in target: NutritionBudgetTarget?) -> NutrientGoal? {
        guard let target else { return nil }
        let value: Double? =
            switch self {
            case .calories: target.calories
            case .protein: target.protein
            case .carbs: target.carbs
            case .fat: target.fat
            case .fiber: target.fiber
            }
        guard let value, value > 0 else { return nil }
        switch self {
        case .protein, .fiber: return .minimum(value)
        case .calories, .carbs, .fat: return .budget(value)
        }
    }

    func amount(in totals: MealTotals) -> MeasuredAmount {
        switch self {
        case .calories: MeasuredAmount(totals.macros.calories)
        case .protein: MeasuredAmount(totals.macros.protein)
        case .carbs: MeasuredAmount(totals.macros.carbs)
        case .fat: MeasuredAmount(totals.macros.fat)
        case .fiber: MeasuredAmount(totals.nutrition["fiber"])
        }
    }

    /// The nutrient's key in a manual entry's stored figures.
    var manualKey: String {
        switch self {
        case .calories: "kcal"
        case .protein: "protein"
        case .carbs: "carbs"
        case .fat: "fat"
        case .fiber: "fiber"
        }
    }
}

/// Nutrient totals over a set of foods. Every nutrient keeps its own bounds and coverage, so a food
/// missing fiber leaves the calorie figure complete.
struct MacroRollup: Hashable, Sendable {
    var calories = MeasuredAmount.empty
    var protein = MeasuredAmount.empty
    var carbs = MeasuredAmount.empty
    var fat = MeasuredAmount.empty
    var fiber = MeasuredAmount.empty
    var hasEstimates = false
    var entryCount = 0

    subscript(nutrient: DiaryNutrient) -> MeasuredAmount {
        get {
            switch nutrient {
            case .calories: calories
            case .protein: protein
            case .carbs: carbs
            case .fat: fat
            case .fiber: fiber
            }
        }
        set {
            switch nutrient {
            case .calories: calories = newValue
            case .protein: protein = newValue
            case .carbs: carbs = newValue
            case .fat: fat = newValue
            case .fiber: fiber = newValue
            }
        }
    }

    init() {}

    init(foods: some Sequence<MealNutritionFood>) {
        self = Self.aggregate(foods.map(Self.init(food:)))
    }

    private init(food: MealNutritionFood) {
        self.init(totals: food.totals)
        entryCount = 1
        hasEstimates = food.isEstimate
    }

    private init(totals: MealTotals?) {
        for nutrient in DiaryNutrient.allCases {
            self[nutrient] = totals.map(nutrient.amount) ?? .missing
        }
    }

    /// A manual entry: each figure the person left blank is missing, not zero.
    init(manual nutrients: [String: Double], isEstimate: Bool = false) {
        for nutrient in DiaryNutrient.allCases {
            self[nutrient] = MeasuredAmount(known: nutrients[nutrient.manualKey])
        }
        hasEstimates = isEstimate
        entryCount = 1
    }

    mutating func add(food: MealNutritionFood) {
        self = self + Self(food: food)
    }

    /// Undecoded `totals` from a record payload.
    init(json totals: JSONValue?) {
        for nutrient in DiaryNutrient.allCases {
            let macro =
                nutrient == .fiber
                ? nil : totals?["macros"]?[nutrient == .calories ? "calories" : nutrient.manualKey]
            self[nutrient] = MeasuredAmount(json: macro ?? totals?["nutrition"]?[nutrient.manualKey])
        }
        entryCount = 1
    }

    mutating func add(totals: MealTotals) {
        self = self + Self(totals: totals)
    }

    static func + (lhs: Self, rhs: Self) -> Self {
        aggregate([lhs, rhs])
    }

    private var estimates: [String: MeasureEstimate] {
        var estimates: [String: MeasureEstimate] = [:]
        for nutrient in DiaryNutrient.allCases {
            estimates[nutrient.manualKey] = self[nutrient].estimate
        }
        return estimates
    }

    private static func aggregate(_ rollups: [Self]) -> Self {
        guard rollups.count > 1 else { return rollups.first ?? Self() }
        var sum = Self()
        sum.hasEstimates = rollups.contains(where: \.hasEstimates)
        sum.entryCount = rollups.reduce(0) { $0 + $1.entryCount }
        let estimates = RecipeScaling.aggregateNutrition(rollups.map(\.estimates))
        for nutrient in DiaryNutrient.allCases {
            let sources = rollups.lazy.map { $0[nutrient] }.filter { !$0.isEmpty }
            guard let first = sources.first else { continue }
            sum[nutrient] =
                sources.dropFirst().isEmpty
                ? first : MeasuredAmount(aggregated: estimates[nutrient.manualKey], sources: sources)
        }
        return sum
    }

    func scaled(by factor: Double, upperFactor: Double? = nil) -> Self {
        guard factor != 1 || (upperFactor ?? 1) != 1 else { return self }
        let estimates = self.estimates
        guard !estimates.isEmpty else { return self }
        let result = RecipeScaling.scaleNutritionTotals(
            nutrition: estimates, by: factor, upperFactor: upperFactor)
        var scaled = self
        for nutrient in DiaryNutrient.allCases {
            if let estimate = result.nutrition[nutrient.manualKey] {
                scaled[nutrient].replaceScaledEstimate(estimate)
            }
        }
        return scaled
    }

    func label(_ nutrient: DiaryNutrient) -> String {
        MeasuredText.label(self[nutrient], style: nutrient.style, estimated: hasEstimates)
    }

    func spoken(_ nutrient: DiaryNutrient) -> String {
        let value = MeasuredText.spoken(self[nutrient], style: nutrient.style, estimated: hasEstimates)
        return "\(nutrient.label) \(value)"
    }

    /// `P 12–14 g · C — · F 3 g`.
    var macroLabel: String {
        [DiaryNutrient.protein, .carbs, .fat].map { "\($0.initial) \(label($0))" }.joined(separator: " · ")
    }

    func spokenSummary(_ nutrients: [DiaryNutrient] = [.calories, .protein, .carbs, .fat]) -> String {
        nutrients.map(spoken).joined(separator: ", ")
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

    var hasPlannedItems: Bool { plannedCount > 0 }

    /// Where a nutrient stands against its goal, or nil without one.
    func goalProgress(_ nutrient: DiaryNutrient, projected includesPlanned: Bool = true) -> GoalProgress? {
        nutrient.goal(in: target).map {
            GoalProgress(intake: (includesPlanned ? projected : consumed)[nutrient], goal: $0)
        }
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
                hasEstimates: false)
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
        return NutritionDayProgress(
            personID: personID, personName: personName,
            consumed: consumed, plannedOnly: plannedOnly, projected: projected,
            target: target, loggedCount: loggedCount, assumedCount: assumedCount,
            plannedCount: plannedCount, skippedCount: skippedCount,
            hasEstimates: person.hasEstimates || projected.hasEstimates)
    }
}

/// Live preview of how adding/changing a food or shared portion affects one household member.
struct BudgetImpactPreview: Identifiable, Sendable {
    var id: String { personID }
    let personID: String
    let personName: String
    /// The food being saved, on its own.
    let portion: MacroRollup
    /// `true` when `portion` takes the place of one already in the diary.
    let isReplacing: Bool
    /// The day once saved.
    let resulting: MacroRollup
    let target: NutritionBudgetTarget?

    func goalProgress(_ nutrient: DiaryNutrient) -> GoalProgress? {
        nutrient.goal(in: target).map { GoalProgress(intake: resulting[nutrient], goal: $0) }
    }
}

// MARK: - People, Recent/Frequent, and Leftover Candidates

package struct NutritionPersonOption: Identifiable, Hashable, Sendable {
    package let id: String
    package let name: String
}

struct RecentFrequentFood: Identifiable, Hashable, Sendable {
    typealias Source = DiaryLogDraft.Source

    let id: String
    let name: String
    let source: Source
    var fdcID: Int? = nil
    var portionDescription: String? = nil
    let lastAmount: (value: Double, unit: String)?
    let lastEaterID: String?
    let count: Int
    let lastDate: String
    let isEstimate: Bool

    func draft(for personID: String) -> DiaryLogDraft {
        let amount = lastAmount.map { DiaryAmount(value: $0.value, unit: $0.unit) }
        let fallback: DiaryAmount?
        switch source {
        case .product, .ingredient: fallback = DiaryAmount(value: 1, unit: "serving")
        case .manual: fallback = nil
        }
        return DiaryLogDraft(
            id: id, name: name, source: source, personID: personID, amount: amount ?? fallback,
            isEstimate: isEstimate, fdcID: fdcID, portionDescription: portionDescription)
    }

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
        case .manual: fdcID == nil ? "Quick Add" : "USDA"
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

struct RecipeSuggestionFamily: Identifiable {
    let id: String
    let recipes: [DiaryRecipeSuggestion]

    var title: String {
        if let base = recipes.first(where: { $0.recipeId == id }) { return base.name }
        return recipes.first.map { "\($0.name) and related recipes" } ?? "Related recipes"
    }

    static func group(_ suggestions: [DiaryRecipeSuggestion]) -> [Self] {
        let byBase = Dictionary(grouping: suggestions) { $0.baseRecipeId ?? $0.recipeId }
        var seen: Set<String> = []
        return suggestions.compactMap { recipe in
            let base = recipe.baseRecipeId ?? recipe.recipeId
            guard seen.insert(base).inserted, let recipes = byBase[base] else { return nil }
            return Self(id: base, recipes: recipes)
        }
    }
}

extension DiaryRecipeSuggestion {
    var openCooks: [DiaryRecentPreparation] {
        recentPreparations ?? [recentPreparation].compactMap { $0 }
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
    let recipeServings: MeasuredBounds?
    let recipeYieldGrams: MeasuredBounds?
    let recipeYields: [IngredientParser.Amount]
    let actualYieldGrams: Int?
    let estimatedYieldGrams: Int?
    let sharedGrams: Int
    let isClosed: Bool
    /// Nutrition of the whole cooked batch.
    let batch: MacroRollup

    /// Best known total cooked batch weight. Stored measurements already account for scale.
    var effectiveYieldGrams: MeasuredBounds? {
        if let actual = actualYieldGrams, actual > 0 { return MeasuredBounds(Double(actual)) }
        if let estimated = estimatedYieldGrams, estimated > 0 { return MeasuredBounds(Double(estimated)) }
        return recipeYieldGrams?.scaled(by: scale)
    }

    var nutrition: BatchNutrition {
        BatchNutrition(
            totals: batch,
            yieldGrams: effectiveYieldGrams,
            servings: recipeServings, yields: recipeYields, scale: scale)
    }
}

/// A cooked batch: its whole nutrition, and how much food it makes by weight and by serving. Either
/// yield may be a range; the batch's own total never widens because of it.
struct BatchNutrition: Hashable, Sendable {
    var totals: MacroRollup
    var yieldGrams: MeasuredBounds?
    private let recipeServings: MeasuredBounds?
    private let yields: [IngredientParser.Amount]
    private let scale: Double

    /// Servings and yields are authored at 1×. The cooked weight and totals are at preparation scale.
    init(
        totals: MacroRollup, yieldGrams: MeasuredBounds?, servings: MeasuredBounds?,
        yields: [IngredientParser.Amount] = [], scale: Double = 1
    ) {
        self.totals = totals
        self.yieldGrams = yieldGrams
        self.recipeServings = servings
        self.yields = yields
        self.scale = scale
    }

    var servings: MeasuredBounds? { recipeServings?.scaled(by: scale) }

    private func factor(for amount: IngredientParser.Amount) -> RecipePortion.Bounds? {
        RecipePortion.factor(
            for: amount, yieldGrams: yieldGrams?.portionBounds, yields: yields,
            servings: recipeServings?.portionBounds, scale: scale)
    }

    func convert(_ amount: DiaryAmount, to unit: String) -> DiaryAmount? {
        if let converted = amount.converted(to: unit) { return converted }
        guard let source = factor(for: .init(unit: amount.unit, value: amount.value)),
            let target = factor(for: .init(unit: unit, value: 1)),
            source.upper == nil, target.upper == nil, target.lower > 0
        else { return nil }
        let value = source.lower / target.lower
        return value.isFinite && value > 0 ? .init(value: value, unit: unit) : nil
    }

    func portionUnitLabel(_ unit: String) -> String {
        guard ["serving", "batch"].contains(unit),
            let weight = convert(.init(value: 1, unit: unit), to: "g")
        else { return unit }
        return "\(unit.capitalized) (\(weight.label))"
    }

    /// One portion's share of the batch. Nil when nothing says how much of the batch it is.
    func portion(_ value: Double, unit: String, upperValue: Double? = nil) -> MacroRollup? {
        guard let factor = factor(for: .init(unit: unit, value: value, upperValue: upperValue))
        else { return nil }
        return totals.scaled(by: factor.lower, upperFactor: factor.upper)
    }
}

extension MeasuredBounds {
    var portionBounds: RecipePortion.Bounds {
        .init(lower: lower, upper: isPoint ? nil : upper)
    }
}

extension GetMealPreparationsOutPreparationsItem {
    var batchNutrition: BatchNutrition {
        let yield: MeasuredBounds? =
            if case .value1(let basis) = yieldBasis {
                MeasuredBounds(lower: basis.lowerGrams, upper: basis.upperGrams)
            } else {
                nil
            }
        let yields: [IngredientParser.Amount] =
            recipeYield.map { amount in
                [.init(unit: amount.unit, value: amount.value, upperValue: amount.upperValue)]
                    + (amount.equivalents ?? []).map {
                        .init(unit: $0.unit, value: $0.value, upperValue: $0.upperValue)
                    }
            } ?? []
        var batchTotals = MacroRollup()
        batchTotals.add(totals: totals)
        return BatchNutrition(
            totals: batchTotals, yieldGrams: yield,
            servings: recipeServings.map {
                MeasuredBounds(lower: $0, upper: recipeServingsUpper)
            }, yields: yields, scale: scale)
    }
}

extension GetMealPreparationsOutPreparationsItemPortionsItem {
    struct Identity: Hashable {
        let mealID: String
        let eaterID: String
    }

    var portionIdentity: Identity { .init(mealID: targetMeal.id, eaterID: eater.id) }
}

/// Extracts `RecentFrequentFood` and `RecipePreparationCandidate` records from `EntityCatalog[.meal]` rows.
enum MealHistoryExtractor {
    static func recentAndFrequentFoods(from mealRows: [EntityRow]) -> [RecentFrequentFood] {
        struct Accumulator {
            var name: String
            var source: RecentFrequentFood.Source
            var fdcID: Int?
            var portionDescription: String?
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
                let confirmedEaterID = entry["intakeIntent"]?.stringValue == "logged" ? eaterID : nil
                let isEstimate = entry["isEstimate"]?.boolValue ?? false
                let parsedAmount: (value: Double, unit: String)? = entry["amount"].flatMap { amt in
                    guard let value = amt["value"]?.doubleValue,
                        let unit = amt["unit"]?.stringValue, !unit.isEmpty
                    else { return nil }
                    return (value, unit)
                }

                let fdcID =
                    kind == "manual"
                    ? (entry["usda"]?["food"]?["fdcId"]?.doubleValue
                        ?? entry["usda"]?["fdcId"]?.doubleValue
                        ?? entry["nutrients"]?["usda"]?["food"]?["fdcId"]?.doubleValue)
                        .flatMap { Int(exactly: $0) }.flatMap { $0 > 0 ? $0 : nil }
                    : nil
                let portionDescription =
                    fdcID != nil
                    ? entry["usda"]?["portionDescription"]?.stringValue
                        ?? entry["nutrients"]?["usda"]?["portionDescription"]?.stringValue
                    : nil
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
                        existing.lastEaterID = confirmedEaterID
                        existing.isEstimate = isEstimate
                        existing.fdcID = fdcID
                        existing.portionDescription = portionDescription
                        if case .manual = source { existing.source = source }
                    }
                    buckets[key] = existing
                } else {
                    buckets[key] = Accumulator(
                        name: name, source: source, fdcID: fdcID, portionDescription: portionDescription,
                        lastAmount: parsedAmount,
                        lastEaterID: confirmedEaterID, count: 1, lastDate: mealDate, isEstimate: isEstimate)
                }
            }
        }

        return buckets.map { key, acc in
            RecentFrequentFood(
                id: key, name: acc.name, source: acc.source, fdcID: acc.fdcID,
                portionDescription: acc.portionDescription, lastAmount: acc.lastAmount,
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
                let recipe = item["recipe"]
                let servings = RecipeSummaryModel.servings(in: recipe)
                let yield = RecipeSummaryModel.yieldGrams(in: recipe)
                let actualYield = item["actualYieldGrams"]?.doubleValue.map { Int($0.rounded()) }
                let estimatedYield = item["estimatedYieldGrams"]?.doubleValue.map { Int($0.rounded()) }
                let sharedGrams = item["sharedGrams"]?.doubleValue.map { Int($0.rounded()) } ?? 0
                results.append(
                    RecipePreparationCandidate(
                        mealRecipeID: mealRecipeID, sourceMealID: row.id,
                        sourceMealDate: mealDate, sourceMealName: mealName,
                        recipeID: recipeID, recipeName: recipeName, scale: scale,
                        recipeServings: servings, recipeYieldGrams: yield,
                        recipeYields: RecipeSummaryModel.yieldAmounts(in: recipe),
                        actualYieldGrams: actualYield,
                        estimatedYieldGrams: estimatedYield, sharedGrams: sharedGrams,
                        isClosed: isClosed, batch: MacroRollup(json: item["scaledTotals"])))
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

// MARK: - 22-Nutrient Catalog (mirrors packages/schemas/src/usda-food.ts)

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

    static func shiftDay(_ day: String, by offset: Int) -> String? {
        guard let date = HouseholdDay.date(from: day) else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = HouseholdDay.timeZone
        guard let moved = calendar.date(byAdding: .day, value: offset, to: date) else { return nil }
        return HouseholdDay.string(for: moved)
    }
}
