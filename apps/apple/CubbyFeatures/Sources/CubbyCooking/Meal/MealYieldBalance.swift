import CubbyKit
import Foundation

/// One cooked batch on a meal: what it weighed, who has portions, and what is left. Every weight keeps
/// its range, and a weight nobody recorded stays unknown instead of reading as nothing.
struct MealYieldBalance: Identifiable {
    enum Basis: Hashable {
        case weighed
        case estimated
        case recipe
        case missing

        var label: String {
            switch self {
            case .weighed: "Weighed"
            case .estimated: "Estimated"
            case .recipe: "From the recipe's yield"
            case .missing: "Not recorded"
            }
        }
    }

    struct Portion: Identifiable {
        let id: String
        let eater: String
        /// The meal this portion was for, when it is another day's.
        let otherMeal: String?
        let amount: String
        let batchShare: MeasuredAmount
        let state: NutritionEntryState
        let nutrition: MacroRollup
        let cost: MeasuredAmount
    }

    struct Container: Identifiable {
        let id: Int
        let label: String
        let grams: Double
    }

    let id: String
    let recipeID: String
    let recipeName: String
    let scale: Double
    /// Nil when the batch was cooked for this meal; otherwise the meal it came from.
    let cookedOn: String?
    let basis: Basis
    let yield: MeasuredAmount
    let containers: [Container]
    let eaten: MeasuredAmount
    let shared: MeasuredAmount
    let remaining: MeasuredAmount
    /// Grams portioned beyond the batch's yield.
    let overAssigned: Double?
    let isClosed: Bool
    let cost: MeasuredAmount
    let note: String?
    let warnings: [String]
    let portions: [Portion]

    init(_ item: GetMealPreparationsOutPreparationsItem, mealID: String) {
        id = item.mealRecipeId
        recipeID = item.recipe.id
        recipeName = item.recipe.name
        scale = item.scale
        cookedOn = item.preparedHere ? nil : item.sourceMeal.date.rawValue
        isClosed = (item.closedAt.valueIfPresent ?? nil) != nil
        cost = MeasuredAmount(item.totals.cost)
        note = item.cookNote.valueIfPresent ?? nil
        warnings = item.warnings?.map(\.message) ?? []

        let bounds: MeasuredBounds?
        switch item.yieldBasis {
        case .value1(let value):
            bounds = MeasuredBounds(lower: value.lowerGrams, upper: value.upperGrams)
            basis =
                switch value.kind {
                case .actual: .weighed
                case .estimated: .estimated
                case .recipe, .unrecognized: .recipe
                }
        case .value2, .unrecognized:
            bounds = nil
            basis = .missing
        }
        yield = bounds.map { MeasuredAmount($0) } ?? .missing
        let weighed = (item.yieldDetails.valueIfPresent ?? nil)?.containers ?? []
        containers = weighed.enumerated().map { index, container in
            Container(
                id: index, label: container.label, grams: container.grossGrams - container.tareGrams)
        }

        let summary = item.sourceSummary
        let consumed = summary.flatMap { $0.consumedGrams.valueIfPresent ?? nil }
        let sharedGrams = Double(item.sharedGrams)
        eaten = MeasuredAmount(known: consumed)
        shared = MeasuredAmount(MeasuredBounds(sharedGrams))
        if let exact = summary.flatMap({ $0.physicalRemainingGrams.valueIfPresent ?? nil }) {
            remaining = MeasuredAmount(MeasuredBounds(max(0, exact)))
        } else {
            remaining = Self.remaining(of: bounds, consumed: consumed, shared: sharedGrams)
        }
        overAssigned = summary?.unassignedGrams.flatMap { $0 < 0 ? -$0 : nil }

        portions = item.portions.map { portion in
            var nutrition = MacroRollup()
            nutrition.entryCount = 1
            nutrition.add(totals: portion.totals)
            let isHere = portion.targetMeal.id == mealID
            return Portion(
                id: "\(portion.targetMeal.id)|\(portion.eater.id)", eater: portion.eater.name,
                otherMeal: isHere ? nil : portion.targetMeal.date.rawValue,
                amount: ValueFormat.amount(unit: portion.amount.unit, value: portion.amount.value),
                batchShare: MeasuredAmount(portion.batchShare).scaled(by: 100),
                state: NutritionEntryState(portion.intakeState), nutrition: nutrition,
                cost: MeasuredAmount(portion.totals.cost))
        }
    }

    /// A ranged yield leaves a ranged remainder. Unknown when the yield or what was eaten is unknown.
    static func remaining(of yield: MeasuredBounds?, consumed: Double?, shared: Double) -> MeasuredAmount {
        guard let yield, let consumed else { return .missing }
        let used = consumed + shared
        return MeasuredAmount(
            MeasuredBounds(lower: max(0, yield.lower - used), upper: max(0, yield.upper - used)))
    }
}

extension NutritionEntryState {
    init(_ state: MealIntakeState) {
        switch state {
        case .logged: self = .logged
        case .planned: self = .planned
        case .assumedEaten: self = .assumed
        case .skipped, .unrecognized: self = .skipped
        }
    }
}
