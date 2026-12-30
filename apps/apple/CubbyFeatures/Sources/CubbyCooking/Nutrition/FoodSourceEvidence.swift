import CubbyAppCore
import CubbyAppServices
import CubbyKit
import Foundation
import Observation

/// How well a food's figures are supported, nutrient by nutrient.
struct FoodCoverage {
    struct Item: Identifiable {
        var id: String { nutrient.key }
        let nutrient: NutrientCatalogItem
        let amount: MeasuredAmount
    }

    /// Known only from some of the alternatives, which stand in for the rest.
    let proxied: [Item]
    /// A known subtotal with contributions missing.
    let partial: [Item]
    let missing: [Item]
    let pending: [Item]
    /// Stated as zero because a label left the nutrient out.
    let inferredZero: [Item]
    let supplemented: [Item]

    var isComplete: Bool { proxied.isEmpty && partial.isEmpty && missing.isEmpty && pending.isEmpty }

    init(_ amount: (String) -> MeasuredAmount) {
        let items = NutrientCatalogItem.all.map { Item(nutrient: $0, amount: amount($0.key)) }
        proxied = items.filter { $0.amount.bounds != nil && $0.amount.hasProxy }
        partial = items.filter { $0.amount.bounds != nil && $0.amount.hasUnknownContribution }
        pending = items.filter { $0.amount.bounds == nil && $0.amount.hasPending }
        missing = items.filter { $0.amount.bounds == nil && !$0.amount.hasPending }
        supplemented = items.filter { $0.amount.bounds?.supplementFdcIds.isEmpty == false }
        inferredZero = items.filter { ($0.amount.bounds?.inferredZeroCount ?? 0) > 0 }
    }
}

/// What the catalog knows about one ingredient's calories, read from that ingredient's own record.
enum IngredientEvidence: Hashable {
    /// Every alternative states calories.
    case full
    /// Only some do, and they stand in for the rest.
    case proxy(covered: Int, total: Int)
    /// A generic USDA entry stands in for the product actually used.
    case genericReference
    case missing

    init(raw: JSONValue) {
        guard let comparison = IngredientNutritionComparison(raw["nutritionComparison"]) else {
            let nutrition = FoodIdentityPresentation.catalogNutrition(
                raw, reference: .init(key: .ingredient, id: raw["id"]?.stringValue ?? ""))
            self = nutrition.hasCalories ? .full : .missing
            return
        }
        let calories = comparison.amount("kcal", quantity: 100)
        if calories.bounds == nil {
            self = .missing
        } else if calories.hasProxy {
            self = .proxy(covered: calories.covered, total: calories.alternatives)
        } else if comparison.products.allSatisfy({ $0.referenceFDCID != nil }) {
            self = .genericReference
        } else {
            self = .full
        }
    }

    var label: String {
        switch self {
        case .full: "Calories known"
        case .proxy(let covered, let total): "Proxy: \(covered) of \(total) products state calories"
        case .genericReference: "Estimated from a generic USDA food"
        case .missing: "No calories recorded"
        }
    }

    /// Weakest evidence first, so the ingredients worth fixing lead the list.
    var rank: Int {
        switch self {
        case .missing: 0
        case .proxy: 1
        case .genericReference: 2
        case .full: 3
        }
    }
}

/// Reads the records behind one diary food: an ingredient's products, or each ingredient of a recipe.
@MainActor
@Observable
final class FoodSourceModel {
    struct Ingredient: Identifiable, Hashable {
        let id: String
        let name: String
        let isRecipe: Bool
        /// Nil until its record is read, and for a recipe used as an ingredient.
        var evidence: IngredientEvidence?
        var didFail = false
    }

    typealias RecordReader = @MainActor @Sendable (EntityKey, String) async throws -> JSONValue?

    private struct MissingSource: LocalizedError {
        let kind: String

        var errorDescription: String? { "This \(kind) is no longer available." }
    }

    private(set) var comparison: IngredientNutritionComparison?
    private(set) var ingredients: [Ingredient] = []
    private(set) var isLoading = false
    private(set) var failure: String?

    private let read: RecordReader

    init(read: @escaping RecordReader) { self.read = read }

    convenience init(client: CubbyClient) {
        self.init { key, id in try await client.row(EntityCatalog[key], id: id)?.raw }
    }

    /// Distinct ingredients in recipe order, with sub-recipes kept apart.
    static func ingredients(inRecipe raw: JSONValue) -> [Ingredient] {
        var seen: Set<String> = []
        return (raw["sections"]?.arrayValue ?? [])
            .flatMap { $0["ingredients"]?.arrayValue ?? [] }
            .compactMap { line -> Ingredient? in
                let isRecipe = line["ingredient"]?["id"]?.stringValue == nil
                guard let target = isRecipe ? line["recipe"] : line["ingredient"],
                    let id = target["id"]?.stringValue, seen.insert(id).inserted
                else { return nil }
                return Ingredient(
                    id: id, name: target["name"]?.stringValue ?? "Ingredient", isRecipe: isRecipe)
            }
    }

    func load(_ food: MealNutritionFood) async {
        guard !isLoading else { return }
        isLoading = true
        failure = nil
        defer { isLoading = false }
        do {
            switch food {
            case .ingredient(let item):
                guard let raw = try await read(.ingredient, item.ingredientId) else {
                    comparison = nil
                    throw MissingSource(kind: "ingredient")
                }
                try Task.checkCancellation()
                comparison = IngredientNutritionComparison(raw["nutritionComparison"])
            case .recipe(let item):
                guard let raw = try await read(.recipe, item.recipeId) else {
                    ingredients = []
                    throw MissingSource(kind: "recipe")
                }
                try Task.checkCancellation()
                ingredients = Self.ingredients(inRecipe: raw)
                await loadEvidence()
            case .product, .manual, .unrecognized:
                return
            }
        } catch {
            guard !Task.isCancelled else { return }
            failure = error.userMessage
            Diagnostics.report(error, context: "nutrition.source")
        }
    }

    /// One detail read per ingredient, in turn: no operation returns a recipe's evidence together.
    private func loadEvidence() async {
        for index in ingredients.indices where !ingredients[index].isRecipe {
            do {
                let raw = try await read(.ingredient, ingredients[index].id)
                try Task.checkCancellation()
                ingredients[index].evidence = raw.map(IngredientEvidence.init(raw:))
                ingredients[index].didFail = raw == nil
            } catch {
                guard !Task.isCancelled else { return }
                ingredients[index].didFail = true
                Diagnostics.report(error, context: "nutrition.source.ingredient")
            }
        }
    }

    var ranked: [Ingredient] {
        ingredients.enumerated().sorted { lhs, rhs in
            let left = lhs.element.evidence?.rank ?? 4
            let right = rhs.element.evidence?.rank ?? 4
            return left != right ? left < right : lhs.offset < rhs.offset
        }.map(\.element)
    }
}
