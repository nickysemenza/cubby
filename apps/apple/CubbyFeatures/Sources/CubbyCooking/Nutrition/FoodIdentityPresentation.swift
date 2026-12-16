import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

enum FoodIdentityPresentation {
    static func usdaBasis(_ raw: JSONValue) -> (unit: String, serving: Double?) {
        let label = raw["brandedFoodInfo"]?["serving"]
        return RecipeScaling.foodBasis(
            size: label?["serving_size"]?.doubleValue, unit: label?["serving_size_unit"]?.stringValue,
            portions: (raw["portionInfoRaw"]?.arrayValue ?? []).compactMap { row in
                guard let amount = row["amount"]?.doubleValue, let grams = row["gram_weight"]?.doubleValue
                else { return nil }
                return (amount, row["modifier"]?.stringValue, grams)
            })
    }

    static func usdaNutrients(_ raw: JSONValue) -> [String: Double] {
        let values = raw["nutritionInfo"]?["nutrientsPer100"]
        return ["kcal": "208", "protein": "203", "carbs": "205", "fat": "204", "fiber": "291"]
            .compactMapValues { values?[$0]?.doubleValue }
    }

    static func usdaFacts(
        _ raw: JSONValue, kcalPer100: Double?, resolved: (unit: String, serving: Double?)? = nil
    ) -> [String] {
        let basis = resolved ?? usdaBasis(raw)
        let brand = raw["brandedFoodInfo"]
        let info = raw["foodInfo"]
        let serving = brand?["serving"]
        let dataType = info?["data_type"]?.stringValue ?? raw["dataType"]?.stringValue
        let dataTypeLabel: String? =
            switch dataType {
            case "branded_food": "Branded"
            case "sr_legacy_food": "SR Legacy"
            case "foundation_food": "Foundation"
            case "survey_fndds_food": "Survey"
            default: dataType?.replacingOccurrences(of: "_", with: " ").capitalized
            }
        let brandName = brand?["brand_name"]?.stringValue ?? raw["brandName"]?.stringValue
        let brandOwner = brand?["brand_owner"]?.stringValue ?? raw["brandOwner"]?.stringValue
        let servingSize = serving?["serving_size"]?.doubleValue
        let servingUnit = serving?["serving_size_unit"]?.stringValue
        let servingLabel: String?
        if let amount = basis.serving {
            let label = brand?["serving"] == nil ? "USDA reference serving" : "Serving"
            servingLabel = "\(label): \(ValueFormat.amount(unit: basis.unit, value: amount))"
        } else if let servingSize, let servingUnit, servingSize > 0, !servingUnit.isEmpty {
            servingLabel = "Serving: \(ValueFormat.amount(unit: servingUnit, value: servingSize))"
        } else {
            servingLabel = serving?["household_serving_fulltext"]?.stringValue
        }
        return [
            brandName.flatMap { $0.isEmpty ? nil : $0 } ?? brandOwner,
            dataTypeLabel,
            kcalPer100.map { "\(NutritionFormat.kcal($0)) kcal / 100 \(basis.unit)" },
            servingLabel,
        ].compactMap { $0 }.filter { !$0.isEmpty }
    }

    static func catalogNutrition(_ raw: JSONValue, reference: RecordSelection) -> CatalogFoodNutrition {
        if let comparison = IngredientNutritionComparison(raw["nutritionComparison"]) {
            return .init(
                source: "Linked products", basis: "Per 100 \(comparison.unitLabel)", facts: [],
                hasCalories: comparison.amount("kcal", quantity: 100).bounds != nil,
                servingWeight: nil, reference: reference, ingredientComparison: comparison)
        }
        let ingredientProduct = raw["nutritionProduct"]
        let display = raw["nutritionDisplay"] ?? ingredientProduct?["display"]
        let source: String? =
            switch display?["source"]?.stringValue {
            case "label": "Label"
            case "usda": "USDA"
            default: nil
            }
        let basis = display?["basis"]?.stringValue
        let kcal = display?["rows"]?.arrayValue?.first {
            ["kcal", "energy"].contains($0["key"]?.stringValue ?? "")
        }?["amount"]?.doubleValue
        let brand = raw.recordValue("brandName")?.stringValue ?? ingredientProduct?["brandName"]?.stringValue
        let usda = display?["usda"]
        let food = raw.recordValue("food")
        let resolved = food.map(usdaBasis)
        let servingWeight = packageServingWeight(raw) ?? (resolved?.unit == "g" ? resolved?.serving : nil)
        let labelNutrients = raw.recordValue("labelNutrition")?["nutrients"]
        let facts = [
            servingWeight.map { "1 serving = \(ValueFormat.amount(unit: "g", value: $0))" },
            brand, usda?["description"]?.stringValue, usda?["dataTypeLabel"]?.stringValue,
            kcal.map { value in
                ["\(NutritionFormat.kcal(value)) kcal", basis].compactMap { $0 }.joined(separator: " · ")
            },
        ].compactMap { $0 }.filter { !$0.isEmpty }
        return .init(
            source: source, basis: basis, facts: facts, hasCalories: kcal != nil,
            servingWeight: servingWeight,
            reference: reference,
            labelServingNutrients: labelNutrients?.objectValue?.compactMapValues(\.doubleValue),
            usdaPer100: labelNutrients?.objectValue == nil ? food.map(usdaNutrients) ?? [:] : [:],
            usdaUnit: resolved?.unit,
            usdaServing: resolved?.serving)
    }

    static func packageServingWeight(_ raw: JSONValue) -> Double? {
        if let grams = raw.recordValue("labelNutrition")?["servingGrams"]?.doubleValue,
            grams.isFinite, grams > 0
        {
            return grams
        }
        for mapping in raw.recordValue("unitMappings")?.arrayValue ?? [] {
            for (portion, mass) in [(mapping["a"], mapping["b"]), (mapping["b"], mapping["a"])] {
                guard let portion, let mass,
                    ["serving", "servings"].contains(portion["unit"]?.stringValue?.lowercased() ?? ""),
                    mass["unit"]?.stringValue == "g",
                    let count = portion["value"]?.doubleValue, count.isFinite, count > 0,
                    let grams = mass["value"]?.doubleValue, grams.isFinite, grams > 0,
                    portion["upperValue"] == nil || portion["upperValue"] == .null,
                    mass["upperValue"] == nil || mass["upperValue"] == .null
                else { continue }
                return grams / count
            }
        }
        return nil
    }

    static func day(_ value: String) -> String {
        DatePresentation.format(day: value, as: .dateShort) ?? value
    }

    static func dateSpan(first: String, last: String) -> String {
        first == last ? day(first) : "\(day(first)) – \(day(last))"
    }

    static func leftovers(cookedOn: String, grams: MeasuredBounds?, servings: MeasuredBounds?) -> String {
        let amount =
            grams.map {
                ValueFormat.amount(unit: "g", value: $0.lower, upperValue: $0.isPoint ? nil : $0.upper)
            }
            ?? servings.map {
                ValueFormat.amount(unit: "serving", value: $0.lower, upperValue: $0.isPoint ? nil : $0.upper)
            }
        return ["Cooked \(day(cookedOn))", amount.map { "\($0) left" }]
            .compactMap { $0 }.joined(separator: " · ")
    }
}

extension DiaryRecentPreparation {
    // A zero lower remainder travels as null so it cannot prefill an empty portion.
    var gramsLeft: MeasuredBounds? {
        guard remainingGrams != nil || remainingGramsUpper != nil else { return nil }
        return MeasuredBounds(lower: remainingGrams ?? 0, upper: remainingGramsUpper)
    }
    var servingsLeft: MeasuredBounds? {
        guard remainingServings != nil || remainingServingsUpper != nil else { return nil }
        return MeasuredBounds(lower: remainingServings ?? 0, upper: remainingServingsUpper)
    }
}

extension DiaryHistorySubject {
    var input: DiaryHistorySubjectInput? {
        switch self {
        case .product(let value): .product(.init(productId: value.productId))
        case .ingredient(let value): .ingredient(.init(ingredientId: value.ingredientId))
        case .recipe(let value): .recipe(.init(recipeId: value.recipeId))
        case .unrecognized: nil
        }
    }
}

extension MealNutritionFood {
    var provenance: NutritionProvenance? {
        switch self {
        case .product(let food): food.nutritionProvenance.valueIfPresent ?? nil
        case .ingredient(let food): food.nutritionProvenance.valueIfPresent ?? nil
        case .recipe(let food): food.nutritionProvenance.valueIfPresent ?? nil
        case .manual(let food): food.nutritionProvenance.valueIfPresent ?? nil
        case .unrecognized: nil
        }
    }

    var sourceLabel: String? {
        switch provenance?.source {
        case .label: return "Label"
        case .usda: return "USDA"
        case .recipe: return "Recipe"
        case .manual: return "Manual"
        case .unrecognized, nil: break
        }
        switch self {
        case .recipe: return "Recipe"
        case .manual: return "Manual"
        case .product, .ingredient, .unrecognized: return nil
        }
    }
}

struct NutritionWarningLine: View {
    let message: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
            Image(.warning).foregroundStyle(CubbyTokens.warning)
                .accessibilityHidden(true)
            Text(message).foregroundStyle(.secondary)
        }
        .font(.footnote)
    }
}

struct CatalogFoodNutrition {
    let source: String?
    let basis: String?
    let facts: [String]
    let hasCalories: Bool
    let servingWeight: Double?
    let reference: RecordSelection?
    var ingredientComparison: IngredientNutritionComparison?
    var labelServingNutrients: [String: Double]?
    var usdaPer100: [String: Double] = [:]
    var usdaUnit: String?
    var usdaServing: Double?

    func preview(quantity: Double, unit: String, estimated: Bool) -> MacroRollup? {
        if let ingredientComparison {
            return ingredientComparison.preview(quantity: quantity, unit: unit, estimated: estimated)
        }
        guard quantity.isFinite, quantity > 0 else { return nil }
        if !usdaPer100.isEmpty, let usdaUnit {
            let amount: Double
            if unit == usdaUnit {
                amount = quantity
            } else if ["serving", "servings"].contains(unit),
                let size = usdaUnit == "g" ? servingWeight : usdaServing
            {
                amount = RecipeScaling.servingAmount(size, unit: usdaUnit, count: quantity)
            } else {
                return nil
            }
            return MacroRollup(
                manual: RecipeScaling.foodNutrients(usdaPer100, by: amount / 100), isEstimate: estimated)
        }
        guard let labelServingNutrients,
            !labelServingNutrients.isEmpty, let servingWeight, servingWeight > 0
        else { return nil }
        let factor: Double
        switch unit.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "serving", "servings": factor = quantity
        case "g": factor = quantity / servingWeight
        default: return nil
        }
        return MacroRollup(
            manual: RecipeScaling.foodNutrients(labelServingNutrients, by: factor), isEstimate: estimated)
    }
}

extension NutritionDiaryModel {
    func catalogNutrition(for subject: DiaryHistorySubjectInput) async -> CatalogFoodNutrition? {
        let reference: RecordSelection
        switch subject {
        case .product(let food): reference = .init(key: .product, id: food.productId.rawValue)
        case .ingredient(let food): reference = .init(key: .ingredient, id: food.ingredientId)
        case .recipe, .unrecognized: return nil
        }
        guard let row = try? await client.row(EntityCatalog[reference.key], id: reference.id) else {
            return nil
        }
        return FoodIdentityPresentation.catalogNutrition(row.raw, reference: reference)
    }
}
