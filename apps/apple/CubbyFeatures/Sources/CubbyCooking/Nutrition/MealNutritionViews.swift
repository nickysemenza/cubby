import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// Per-person macros with each entered food underneath. `.panels` (inside a record's Form
/// section) presents two people side by side when space permits; `.sections` (a List of its own,
/// the daily screen) gives each person a plain section rather than a card inside a card.
struct MealNutritionPeopleView: View {
    enum Layout {
        case panels
        case sections
    }

    let summary: MealNutritionOut
    var showMealHeadings = false
    var layout: Layout = .panels

    private var hasPartialEstimate: Bool {
        summary.people.contains { $0.shownTotals.macros.containsPartialEstimate }
    }

    private var hasRoughEstimate: Bool {
        summary.people.contains(where: \.shownHasEstimates)
    }

    private var footerNote: String? {
        let notes = [
            hasPartialEstimate
                ? "+ means a known subtotal; some food nutrition is missing. — means unavailable."
                : nil,
            hasRoughEstimate ? "~ includes a rough estimate." : nil,
        ].compactMap { $0 }
        return notes.isEmpty ? nil : notes.joined(separator: " ")
    }

    var body: some View {
        if summary.people.isEmpty {
            Text("No portions entered yet.")
                .font(.callout)
                .foregroundStyle(.secondary)
        } else if layout == .sections {
            ForEach(Array(summary.people.enumerated()), id: \.element.id) { index, person in
                Section {
                    personTotals(person)
                        .padding(.vertical, CubbyTokens.Space.xs)
                    personFoods(person)
                } header: {
                    RecordReferenceLink(
                        ref: RecordReference(entity: .ledgerParty, id: person.id, title: person.name))
                } footer: {
                    if let footerNote, index == summary.people.count - 1 {
                        Text(footerNote)
                    }
                }
            }
        } else {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                LazyVGrid(columns: peopleColumns, alignment: .leading, spacing: CubbyTokens.Space.md) {
                    ForEach(summary.people) { person in
                        personPanel(person)
                    }
                }
                if let footerNote {
                    Text(footerNote)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    private var peopleColumns: [GridItem] {
        [GridItem(.adaptive(minimum: 310), alignment: .top)]
    }

    /// Each food with its meal heading where the meal changes. In a section, each food is its own
    /// row (the List draws separators); in a panel, dividers separate them.
    @ViewBuilder private func personFoods(_ person: MealNutritionPerson) -> some View {
        if person.foods.isEmpty {
            Text("No foods assigned")
                .font(.callout)
                .foregroundStyle(.secondary)
        } else {
            ForEach(
                person.foods.stableKeyed { "\($0.meal?.id ?? ""):\($0.name)" }
            ) { entry in
                let index = entry.position
                let food = entry.value
                if layout == .panels, index > 0 { Divider() }
                if showMealHeadings, let meal = food.meal,
                    index == 0 || person.foods[index - 1].meal?.id != meal.id
                {
                    mealHeading(meal, for: person)
                }
                foodRow(food)
            }
        }
    }

    private func personTotals(_ person: MealNutritionPerson) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            if person.hasPlannedEntries {
                StatusPill(text: "Includes planned", tone: .neutral, symbol: .pending)
            }
            MacroGrid(
                totals: person.shownTotals.macros, cost: person.shownTotals.cost, prominent: true,
                estimated: person.shownHasEstimates)
        }
    }

    private func personPanel(_ person: MealNutritionPerson) -> some View {
        GroupBox {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                personTotals(person)
                personFoods(person)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        } label: {
            RecordReferenceLink(ref: RecordReference(entity: .ledgerParty, id: person.id, title: person.name))
                .font(.cubbyTitle)
        }
    }

    private func foodRow(_ food: MealNutritionFood) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                    foodLink(food)
                        .font(.cubbyTitle)
                    if !food.countsAsActual {
                        StatusPill(
                            text: food.diaryState.label, tone: food.diaryState.pillTone,
                            symbol: food.diaryState.icon)
                    }
                    if food.isEstimate {
                        Text("Est.")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, CubbyTokens.Space.sm)
                            .padding(.vertical, CubbyTokens.Space.xs)
                            .background(.quaternary, in: Capsule())
                    }
                }
                Spacer(minLength: CubbyTokens.Space.sm)
                Text(food.amountDescription)
                    .font(.cubbyLabel.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            if let amount = food.amount, amount.unit != "g", let weight = food.weight {
                Text("Weight: \(Self.formattedFoodWeight(weight))")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            if let totals = food.totals {
                MacroGrid(
                    totals: totals.macros, cost: totals.cost, estimated: food.isEstimate, showsIcons: false)
            } else if case .unrecognized(let raw) = food {
                Text("Unsupported food response: \(String(describing: raw))")
                    .font(.caption).textSelection(.enabled)
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
    }

    private static func formattedFoodWeight(_ weight: MeasureEstimate) -> String {
        MeasuredText.weight(MeasuredAmount(weight))
    }

    @ViewBuilder private func foodLink(_ food: MealNutritionFood) -> some View {
        switch food {
        case .recipe(let recipe):
            RecordReferenceLink(ref: RecordReference(entity: .recipe, id: recipe.recipeId, title: food.name))
        case .product(let product):
            RecordReferenceLink(
                ref: RecordReference(entity: .product, id: product.productId.rawValue, title: food.name))
        case .ingredient(let ingredient):
            RecordReferenceLink(
                ref: RecordReference(entity: .ingredient, id: ingredient.ingredientId, title: food.name))
        case .manual, .unrecognized:
            Text(food.name)
        }
    }

    private func mealLink(_ meal: NutritionMeal) -> some View {
        RecordReferenceLink(ref: RecordReference(entity: .meal, id: meal.id, title: meal.displayName))
    }

    private func mealHeading(_ meal: NutritionMeal, for person: MealNutritionPerson) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            mealLink(meal)
                .font(.cubbyTitle)
            if let subtotal = person.meals.first(where: { $0.meal.id == meal.id }) {
                MacroGrid(
                    totals: person.hasPlannedEntries
                        ? subtotal.projectedTotals.macros : subtotal.totals.macros,
                    estimated: person.hasPlannedEntries
                        ? subtotal.projectedHasEstimates : subtotal.hasEstimates)
            }
        }
        .padding(.top, CubbyTokens.Space.xs)
    }
}

/// Today's compact home summary: one total row per person and no repeated per-food detail.
package struct MealNutritionCompactView: View {
    package let summary: MealNutritionOut

    package init(summary: MealNutritionOut) {
        self.summary = summary
    }

    package var body: some View {
        if summary.people.isEmpty {
            Text("No food logged yet. Add a portion to see nutrition.")
                .font(.callout)
                .foregroundStyle(.secondary)
        } else {
            ForEach(summary.people) { person in
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    Text(person.name).font(.cubbyTitle)
                    if person.hasPlannedEntries {
                        StatusPill(text: "Includes planned", tone: .neutral, symbol: .pending)
                    }
                    MacroGrid(totals: person.shownTotals.macros, estimated: person.shownHasEstimates)
                }
                .padding(.vertical, CubbyTokens.Space.xs)
            }
        }
    }
}

extension MealNutritionPerson {
    /// With plans on the meal, the eaten totals alone would read as zero for food still ahead.
    fileprivate var shownTotals: MealTotals { hasPlannedEntries ? projectedTotals : totals }
    fileprivate var shownHasEstimates: Bool { hasPlannedEntries ? projectedHasEstimates : hasEstimates }
}

private struct MacroGrid: View {
    let totals: MacroSummary
    /// Shown only when some price is known or still being worked out.
    var cost: MeasureEstimate?
    var prominent = false
    var estimated = false
    var showsIcons = true

    var body: some View {
        let facts =
            [
                fact(.calories, totals.calories), fact(.protein, totals.protein), fact(.carbs, totals.carbs),
                fact(.fat, totals.fat),
            ] + costFact
        NutrientGrid(facts: facts, prominent: prominent, showsIcons: showsIcons)
    }

    private var costFact: [NutrientFact] {
        let amount = MeasuredAmount(cost)
        guard amount.bounds != nil || amount.hasPending else { return [] }
        return [NutrientFact(id: "cost", label: "Cost", amount: amount, style: .currency)]
    }

    private func fact(_ nutrient: DiaryNutrient, _ estimate: MeasureEstimate) -> NutrientFact {
        NutrientFact(
            id: nutrient.manualKey, label: nutrient.label, amount: MeasuredAmount(estimate),
            style: nutrient.style, estimated: estimated)
    }
}
