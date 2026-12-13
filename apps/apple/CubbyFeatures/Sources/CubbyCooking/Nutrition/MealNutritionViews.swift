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

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var hasPartialEstimate: Bool {
        summary.people.contains(where: { $0.totals.macros.containsPartialEstimate })
    }

    private var hasRoughEstimate: Bool {
        summary.people.contains(where: \.hasEstimates)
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
                    MacroGrid(
                        totals: person.totals.macros, prominent: true,
                        estimated: person.hasEstimates
                    )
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
        [GridItem(.adaptive(minimum: dynamicTypeSize.isAccessibilitySize ? 280 : 310), alignment: .top)]
    }

    /// Each food with its meal heading where the meal changes. In a section, each food is its own
    /// row (the List draws separators); in a panel, dividers separate them.
    @ViewBuilder private func personFoods(_ person: MealNutritionPerson) -> some View {
        if person.foods.isEmpty {
            Text("No foods assigned")
                .font(.callout)
                .foregroundStyle(.secondary)
        } else {
            ForEach(Array(person.foods.enumerated()), id: \.offset) { index, food in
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

    private func personPanel(_ person: MealNutritionPerson) -> some View {
        GroupBox {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                MacroGrid(
                    totals: person.totals.macros, prominent: true,
                    estimated: person.hasEstimates
                )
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
                    if food.isEstimate {
                        Text("Est.")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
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
                MacroGrid(totals: totals.macros, estimated: food.isEstimate)
            } else if case .unrecognized(let raw) = food {
                Text("Unsupported food response: \(String(describing: raw))")
                    .font(.caption).textSelection(.enabled)
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
    }

    private static func formattedFoodWeight(_ weight: MeasureEstimate) -> String {
        switch weight {
        case .complete(let known)
        where known.upper == nil || abs((known.upper ?? known.lower) - known.lower) < 0.5:
            return ValueFormat.dualWeight(grams: known.lower)
        default:
            return "\(weight.formatted(calories: false)) g"
        }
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
                MacroGrid(totals: subtotal.totals.macros, estimated: subtotal.hasEstimates)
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
                    MacroGrid(totals: person.totals.macros, estimated: person.hasEstimates)
                }
                .padding(.vertical, CubbyTokens.Space.xs)
            }
        }
    }
}

private struct MacroGrid: View {
    let totals: MacroSummary
    var prominent = false
    var estimated = false

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    /// Four across, then two by two, then one column: a figure never wraps its unit or its
    /// partial-estimate "+" onto a second line.
    var body: some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) { cells }
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .top, spacing: CubbyTokens.Space.md) { cells }
                Grid(
                    alignment: .leading, horizontalSpacing: CubbyTokens.Space.md,
                    verticalSpacing: CubbyTokens.Space.sm
                ) {
                    GridRow {
                        macro("Calories", amount: totals.calories, unit: "kcal", calories: true)
                        macro("Protein", amount: totals.protein, unit: "g")
                    }
                    GridRow {
                        macro("Carbs", amount: totals.carbs, unit: "g")
                        macro("Fat", amount: totals.fat, unit: "g")
                    }
                }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) { cells }
            }
        }
    }

    @ViewBuilder private var cells: some View {
        macro("Calories", amount: totals.calories, unit: "kcal", calories: true)
        macro("Protein", amount: totals.protein, unit: "g")
        macro("Carbs", amount: totals.carbs, unit: "g")
        macro("Fat", amount: totals.fat, unit: "g")
    }

    private func macro(
        _ label: String, amount: MeasureEstimate, unit: String, calories: Bool = false
    ) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.caption)
                .foregroundStyle(.secondary)
            let value = amount.formatted(calories: calories)
            let displayValue = estimated && value != "—" ? "~\(value)" : value
            HStack(alignment: .firstTextBaseline, spacing: 3) {
                Text(displayValue)
                    .font(
                        prominent ? .title3.weight(.semibold).monospacedDigit() : .callout.monospacedDigit())
                // The shared cell writes "—" for an unavailable value; a unit beside it says nothing.
                if value != "—" {
                    Text(unit)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .lineLimit(1)
            .fixedSize()
            if let count = amount.inferredZeroCount, count > 0 {
                Text("\(count) inferred from label")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            "\(label): \(amount.accessibilityValue(calories: calories, unit: unit))\(estimated && amount.formatted(calories: calories) != "—" ? " (rough estimate)" : "")\(amount.inferredZeroCount.map { $0 > 0 ? ", \($0) contributors inferred from label" : "" } ?? "")"
        )
    }
}

private extension MeasureEstimate {
    /// The cell text pinned by `golden-vectors/display-format.json`, shared with the web.
    func formatted(calories: Bool) -> String {
        ValueFormat.compactEstimate(self, unit: calories ? .kcal : .macro)
    }

    func accessibilityValue(calories: Bool, unit: String) -> String {
        ValueFormat.estimate(self, measure: calories ? .kcal : .macro, unit: unit)
    }
}
