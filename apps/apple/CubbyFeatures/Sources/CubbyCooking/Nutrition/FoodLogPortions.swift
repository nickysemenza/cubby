import CubbyDesignSystem
import CubbyKit
import Foundation

struct FoodPortionContext {
    var basisUnit = "g"
    var serving: DiaryAmount?
    var servingDescription: String?
    var hasVariableServing = false
    var mappedUnits: [String: DiaryAmount] = [:]
    var namedOptions: [RecipeScaling.FoodPortionOption] = []
    var allowsCustomUnits = true

    enum Unit: Hashable {
        case custom(String)
        case named(RecipeScaling.FoodPortionOption)
    }

    struct Draft {
        var valueText: String
        var unit: Unit

        init(valueText: String, unit: Unit) {
            self.valueText = valueText
            self.unit = unit
        }

        init(_ amount: DiaryAmount) {
            self.init(valueText: amount.editingText, unit: .custom(amount.unit))
        }

        var count: Double? {
            guard let value = Double(valueText.trimmingCharacters(in: .whitespacesAndNewlines)),
                value.isFinite, value > 0
            else { return nil }
            return value
        }
    }

    var defaultAmount: DiaryAmount {
        serving == nil ? .init(value: 100, unit: basisUnit) : .init(value: 1, unit: "serving")
    }

    var standardOptions: [Unit] {
        let conventional: [String]
        if !allowsCustomUnits {
            conventional = [basisUnit]
        } else if basisUnit == "ml" {
            conventional = ["ml", "cup", "tbsp"]
        } else {
            conventional = [basisUnit, "oz"]
        }
        let units =
            (serving == nil && !hasVariableServing ? [] : ["serving"]) + mappedUnits.keys.sorted()
            + conventional
        var seen: Set<String> = []
        return units.filter { seen.insert($0).inserted }.map(Unit.custom)
            + namedOptions.map(Unit.named)
    }

    func options(including selection: Unit) -> [Unit] {
        var options = standardOptions
        if !options.contains(selection), selection != .custom("") { options.insert(selection, at: 0) }
        if allowsCustomUnits { options.append(.custom("")) }
        return options
    }

    func label(for unit: Unit) -> String {
        switch unit {
        case .named(let option):
            return "\(option.label) (\(ValueFormat.amount(unit: "g", value: option.grams)))"
        case .custom("serving") where hasVariableServing && serving == nil:
            return "Serving (weight varies by product)"
        case .custom(let unit):
            guard let equivalent = equivalent(for: .custom(unit)) else {
                return unit.isEmpty ? "Custom unit" : unit
            }
            let name = unit == "serving" ? servingDescription.map { "Serving · \($0)" } ?? "Serving" : unit
            return "\(name) (\(equivalent.label))"
        }
    }

    func equivalent(for unit: Unit) -> DiaryAmount? {
        switch unit {
        case .named(let option): return .init(value: option.grams, unit: "g")
        case .custom("serving"), .custom("servings"): return serving
        case .custom(let unit): return mappedUnits[unit]
        }
    }

    func resolved(_ draft: Draft) -> DiaryAmount? {
        guard let count = draft.count else { return nil }
        if let equivalent = equivalent(for: draft.unit) {
            return Self.scaled(equivalent, by: count)
        }
        guard case .custom(let unit) = draft.unit, !unit.isEmpty else { return nil }
        return .init(value: count, unit: unit)
    }

    func stored(_ draft: Draft) -> DiaryAmount? {
        if allowsCustomUnits, case .custom(let rawUnit) = draft.unit, let count = draft.count {
            let unit = rawUnit.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !unit.isEmpty else { return nil }
            return .init(value: count, unit: unit)
        }
        guard let amount = resolved(draft) else { return nil }
        return amount.converted(to: basisUnit)
    }

    func changing(_ draft: Draft, to unit: Unit) -> Draft {
        guard draft.unit != unit else { return draft }
        let amount = resolved(draft)
        let converted: DiaryAmount?
        if let target = equivalent(for: unit), let value = amount?.converted(to: target.unit)?.value {
            let count = value / target.value
            converted = count.isFinite && count > 0 ? .init(value: count, unit: "") : nil
        } else if case .custom(let target) = unit {
            converted = target.isEmpty ? nil : amount?.converted(to: target)
        } else {
            converted = nil
        }
        return .init(valueText: converted?.editingText ?? "", unit: unit)
    }

    private static func scaled(_ amount: DiaryAmount, by count: Double) -> DiaryAmount? {
        let value = RecipeScaling.servingAmount(amount.value, unit: amount.unit, count: count)
        return value.isFinite && value > 0 ? .init(value: value, unit: amount.unit) : nil
    }
}

extension DiaryAmount {
    var editingText: String {
        let text = String(value)
        return text.hasSuffix(".0") ? String(text.dropLast(2)) : text
    }

    func converted(to target: String) -> DiaryAmount? {
        if unit == target { return self }
        guard let amount = RecipePortion.convert(.init(unit: unit, value: value), to: target),
            amount.upperValue == nil, amount.value.isFinite, amount.value > 0
        else { return nil }
        return .init(value: amount.value, unit: target)
    }
}

struct FoodPortionHistoryRequest: Equatable {
    let subject: DiaryHistorySubjectInput
    let personIDs: [String]
    let slot: DiaryMealSlot

    func accepts(subject: DiaryHistorySubjectInput, personID: String) -> Bool {
        self.subject == subject && personIDs.contains(personID)
    }

    @MainActor
    func defaultAmount(for personID: String, using model: NutritionDiaryModel) async -> DiaryAmount {
        if let confirmed = await fetch(using: model.client)?[personID] { return confirmed }
        return (await model.catalogNutrition(for: subject)?.portionContext ?? .init()).defaultAmount
    }

    func fetch(using client: CubbyClient) async -> [String: DiaryAmount]? {
        guard
            let response = try? await client.diaryUsualAmounts(
                .init(
                    subjects: [subject], ledgerPartyIds: personIDs,
                    mealType: slot.wireMealType.map { MealType(rawValue: $0) }))
        else { return nil }
        return response.amounts.reduce(into: [:]) { defaults, item in
            let returnedSubject: DiaryHistorySubjectInput
            switch item.subject {
            case .product(let food): returnedSubject = .product(.init(productId: food.productId))
            case .ingredient(let food): returnedSubject = .ingredient(.init(ingredientId: food.ingredientId))
            case .recipe(let food): returnedSubject = .recipe(.init(recipeId: food.recipeId))
            case .unrecognized: return
            }
            guard accepts(subject: returnedSubject, personID: item.ledgerPartyId) else { return }
            let amount = item.lastConfirmedAmount
            if let amount, amount.value.isFinite, amount.value > 0, !amount.unit.isEmpty {
                defaults[item.ledgerPartyId] = .init(value: amount.value, unit: amount.unit)
            }
        }
    }
}
