import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The Meal Summary: Matrix | Menu. Matrix is the workbench before cooking (each recipe at its
/// meal scale, the ingredient × recipe cross-tab with a unit switch and a Have | Buy pantry
/// override, the recipe cost beside the meal's energy, and each diner's macros). Menu is the
/// table card after (courses in serif, what else was eaten and by whom, the diners' plates).
/// Matrix leads for a meal still ahead; Menu for one already eaten.
package struct MealSummaryView: View {
    let row: EntityRow
    @State private var mode: Mode

    enum Mode: Hashable { case matrix, menu }

    package init(row: EntityRow) {
        self.row = row
        // Upcoming meals open on the plan; past meals on the menu card.
        let initial: Mode = MealSummaryFacts(raw: row.raw).isAhead ? .matrix : .menu
        _mode = State(initialValue: initial)  // state-init-ok
    }

    package var body: some View {
        let facts = MealSummaryFacts(raw: row.raw)
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
            ChoiceStrip("Meal view", selection: $mode, options: [(.matrix, "Matrix"), (.menu, "Menu")])
                .accessibilityIdentifier("meal.summary.mode")
            switch mode {
            case .matrix: MealMatrixLens(mealID: row.id, facts: facts)
            case .menu: MealMenuLens(mealID: row.id, facts: facts)
            }
        }
    }
}

/// What the meal payload already says: its date, each recipe at its meal scale with scaled cost
/// and energy, the other foods and who ate them, and the meal's totals.
struct MealSummaryFacts {
    struct Recipe: Identifiable, Hashable {
        let id: String
        let recipeID: String
        let name: String
        let scale: Double
        let cost: SummaryEstimate?
        let calories: SummaryEstimate?
    }

    struct Food: Identifiable, Hashable {
        let id: String
        let name: String
        let eater: String?
        let amount: String?
    }

    let date: Date?
    let recipes: [Recipe]
    let foods: [Food]
    let cost: SummaryEstimate?
    let calories: SummaryEstimate?
    let protein: SummaryEstimate?

    init(raw: JSONValue) {
        date = raw["date"]?.stringValue.flatMap(DatePresentation.parse)
        recipes = (raw["recipes"]?.arrayValue ?? []).enumerated().compactMap { index, item in
            guard let recipeID = item["recipeId"]?.stringValue ?? item["recipe"]?["id"]?.stringValue else {
                return nil
            }
            return Recipe(
                id: item["id"]?.stringValue ?? "\(index)", recipeID: recipeID,
                name: item["recipe"]?["name"]?.stringValue ?? recipeID,
                scale: item["scale"]?.doubleValue ?? 1,
                cost: SummaryEstimate(item["scaledTotals"]?["cost"]),
                calories: SummaryEstimate(item["scaledTotals"]?["macros"]?["calories"]))
        }
        foods = (raw["foodEntries"]?.arrayValue ?? []).enumerated().map { index, item in
            let amount = item["amount"].flatMap { amount -> String? in
                guard let value = amount["value"]?.doubleValue else { return nil }
                return ValueFormat.amount(unit: amount["unit"]?.stringValue, value: value)
            }
            return Food(
                id: item["id"]?.stringValue ?? "\(index)", name: item["name"]?.stringValue ?? "Food",
                eater: item["eater"]?["name"]?.stringValue, amount: amount)
        }
        cost = SummaryEstimate(raw["totals"]?["cost"])
        calories = SummaryEstimate(raw["totals"]?["macros"]?["calories"])
        protein = SummaryEstimate(raw["totals"]?["macros"]?["protein"])
    }

    /// A meal dated today or later is still ahead; one with no date is treated as planned.
    var isAhead: Bool {
        guard let date else { return true }
        return date >= Calendar.current.startOfDay(for: .now)
    }

    var figures: [SummaryFigure] {
        [
            cost.map {
                SummaryFigure("Recipe cost", value: ValueFormat.currency($0.lower), isFloor: $0.isPartial)
            },
            calories.map {
                SummaryFigure("Energy", value: ValueFormat.kcal($0.lower), isFloor: $0.isPartial)
            },
            protein.map {
                SummaryFigure(
                    "Protein", value: "\(ValueFormat.number($0.lower.rounded())) g", isFloor: $0.isPartial)
            },
        ].compactMap { $0 }
    }
}

// MARK: - Matrix

private struct MealMatrixLens: View {
    let mealID: String
    let facts: MealSummaryFacts
    @Environment(AppModel.self) private var appModel
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var plans: [String: RecipeCookPlan] = [:]
    @State private var failure: String?
    @State private var units: MealUnitPreference = .match
    @State private var have: Set<String> = []

    private var groupsByRecipe: Bool { typeSize >= .xxLarge }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
            if let hero = facts.figures.first {
                HeroFigureStripView(hero: hero, secondary: Array(facts.figures.dropFirst()))
            }
            recipeStrip
            matrix
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                SummaryBlockHeader("Per diner")
                MealNutritionSlot(mealID: mealID)
            }
        }
        .task(id: facts.recipes.map(\.recipeID)) { await loadPlans() }
    }

    @ViewBuilder private var recipeStrip: some View {
        if !facts.recipes.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                SummaryBlockHeader("Recipes") {
                    Text("\(facts.recipes.count)").font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                ForEach(facts.recipes) { recipe in
                    NavigationLink(value: Route.entityDetail(.recipe, id: recipe.recipeID)) {
                        MealRecipeLine(recipe: recipe)
                    }
                    .buttonStyle(.plain)
                    SheetCardDivider(inset: 0)
                }
            }
        }
    }

    @ViewBuilder private var matrix: some View {
        let rows = MealMatrixRow.rows(recipes: facts.recipes, plans: plans)
        if !rows.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                SummaryBlockHeader("Ingredient × recipe") {
                    Text("Buy \(rows.filter { !have.contains($0.id) }.count)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                if groupsByRecipe {
                    Picker("Units", selection: $units) {
                        ForEach(MealUnitPreference.allCases, id: \.self) { unit in
                            Text(unit.title).tag(unit)
                        }
                    }
                    .pickerStyle(.menu)
                } else {
                    ChoiceStrip(
                        "Units", selection: $units,
                        options: MealUnitPreference.allCases.map { ($0, $0.title) }
                    )
                    .fixedSize()
                }
                MealMatrixGrid(
                    recipes: facts.recipes, rows: rows, units: units, groupsByRecipe: groupsByRecipe,
                    have: $have)
                Text("Have | Buy is a planning override here; recorded stock is unchanged.")
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        } else if let failure {
            InlineLoadFailure(message: failure) { await loadPlans() }
        } else if !facts.recipes.isEmpty, plans.isEmpty {
            LoadingIndicator(label: "Loading ingredients")
        }
    }

    private func loadPlans() async {
        let ids = Set(facts.recipes.map(\.recipeID)).subtracting(plans.keys)
        guard !ids.isEmpty else { return }
        let client = appModel.client
        let descriptor = EntityCatalog[.recipe]
        do {
            for id in ids {
                let row = try await client.row(descriptor, id: id)
                try Task.checkCancellation()
                if let row, let plan = RecipeCookPlan(recipe: row.raw) { plans[id] = plan }
            }
            failure = nil
        } catch {
            guard !Task.isCancelled else { return }
            Diagnostics.report(error, context: "meal.summary.recipes")
            failure = error.userMessage
        }
    }
}

private struct MealRecipeLine: View {
    let recipe: MealSummaryFacts.Recipe

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            Text(recipe.name).font(.subheadline).foregroundStyle(CubbyTokens.interaction).lineLimit(2)
            Text("\(ValueFormat.number(recipe.scale))×").font(.caption.monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            Spacer(minLength: CubbyTokens.Space.sm)
            if let calories = recipe.calories {
                Text(ValueFormat.kcal(calories.lower)).font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            if let cost = recipe.cost {
                HStack(spacing: 2) {
                    Text(ValueFormat.currency(cost.lower)).font(.cubbyData)
                    if cost.isPartial { SummaryFloorMarker() }
                }
            }
        }
        .frame(minHeight: CubbyTokens.hitTarget)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

/// How the matrix prints an amount: as the recipe wrote it, metric where the line states a
/// metric amount, or US where it states a US one. A line with only one system keeps it.
enum MealUnitPreference: CaseIterable, Hashable {
    case match, metric, us

    var title: String {
        switch self {
        case .match: "Match"
        case .metric: "Metric"
        case .us: "US"
        }
    }

    private static let metricUnits: Set<String> = [
        "g", "kg", "ml", "l", "gram", "grams", "kilogram", "kilograms",
    ]

    func pick(_ amounts: [IngredientParser.Amount]) -> IngredientParser.Amount? {
        switch self {
        case .match: amounts.first
        case .metric: amounts.first { Self.metricUnits.contains($0.unit.lowercased()) } ?? amounts.first
        case .us: amounts.first { !Self.metricUnits.contains($0.unit.lowercased()) } ?? amounts.first
        }
    }
}

/// One distinct ingredient across the meal's recipes, with its lines per recipe.
struct MealMatrixRow: Identifiable {
    let id: String
    let name: String
    /// Meal recipe id → that recipe's lines for this ingredient, with the meal scale.
    let cells: [String: [(amounts: [IngredientParser.Amount], scale: Double)]]

    static func rows(recipes: [MealSummaryFacts.Recipe], plans: [String: RecipeCookPlan]) -> [MealMatrixRow] {
        var order: [String] = []
        var names: [String: String] = [:]
        var cells: [String: [String: [(amounts: [IngredientParser.Amount], scale: Double)]]] = [:]
        for recipe in recipes {
            guard let plan = plans[recipe.recipeID] else { continue }
            for line in plan.sections.flatMap(\.ingredients) {
                let key = line.name.lowercased()
                if names[key] == nil {
                    order.append(key)
                    names[key] = line.name
                }
                cells[key, default: [:]][recipe.id, default: []].append((line.amounts, recipe.scale))
            }
        }
        return order.map { MealMatrixRow(id: $0, name: names[$0] ?? $0, cells: cells[$0] ?? [:]) }
    }
}

private struct MealMatrixGrid: View {
    let recipes: [MealSummaryFacts.Recipe]
    let rows: [MealMatrixRow]
    let units: MealUnitPreference
    let groupsByRecipe: Bool
    @Binding var have: Set<String>
    @Environment(\.layoutDirection) private var layoutDirection
    @ScaledMetric(relativeTo: .subheadline) private var ingredientWidth: CGFloat = 116
    @ScaledMetric(relativeTo: .subheadline) private var recipeWidth: CGFloat = 132

    var body: some View {
        if groupsByRecipe {
            recipeGroups
        } else {
            grid
        }
    }

    private var grid: some View {
        ScrollView(.horizontal) {
            Grid(
                alignment: .leading, horizontalSpacing: 0,
                verticalSpacing: CubbyTokens.Space.xs
            ) {
                GridRow {
                    pinnedIngredient { Text("Ingredient") }
                    ForEach(recipes) { recipe in
                        recipeColumn { Text(recipe.name).accessibilityAddTraits(.isHeader) }
                    }
                    Text("Pantry").padding(.leading, CubbyTokens.Space.md)
                }
                .font(.cubbyLabel)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                ForEach(rows) { row in
                    Divider().gridCellUnsizedAxes(.horizontal)
                    GridRow(alignment: .center) {
                        pinnedIngredient {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(row.name).font(.subheadline)
                                if row.cells.count > 1 {
                                    Text("×\(row.cells.count)").font(.caption2.monospacedDigit())
                                        .foregroundStyle(CubbyTokens.warningInk)
                                        .accessibilityLabel("Used in \(row.cells.count) recipes")
                                }
                            }
                            .accessibilityElement(children: .combine)
                        }
                        ForEach(recipes) { recipe in
                            let amount = amountText(row.cells[recipe.id] ?? [])
                            recipeColumn {
                                Text(amount ?? "·")
                                    .font(.subheadline.monospacedDigit())
                                    .foregroundStyle(
                                        amount == nil ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground
                                    )
                                    .accessibilityLabel(
                                        "\(row.name), \(recipe.name), \(amount ?? "Not used")")
                            }
                        }
                        pantryToggle(row)
                            .padding(.leading, CubbyTokens.Space.md)
                    }
                }
            }
            .padding(.vertical, CubbyTokens.Space.xs)
        }
    }

    private func pinnedIngredient(@ViewBuilder content: () -> some View) -> some View {
        let isLeftToRight = layoutDirection == .leftToRight
        return content()
            .fixedSize(horizontal: false, vertical: true)
            .padding(.trailing, CubbyTokens.Space.sm)
            .frame(width: ingredientWidth, alignment: .leading)
            .frame(maxHeight: .infinity)
            .background(CubbyTokens.surface)
            .overlay(alignment: .trailing) {
                Rectangle().fill(CubbyTokens.hairline).frame(width: CubbyTokens.hairlineWidth)
            }
            // Offset only the drawing, keeping the labels and amounts in the same Grid rows.
            .visualEffect { content, proxy in
                let viewport = proxy.bounds(of: .scrollView(axis: .horizontal)) ?? .zero
                let offset =
                    isLeftToRight
                    ? max(0, viewport.minX) : min(0, viewport.maxX - proxy.size.width)
                return content.offset(x: offset)
            }
            .zIndex(1)
    }

    private func recipeColumn(@ViewBuilder content: () -> some View) -> some View {
        content()
            .multilineTextAlignment(.trailing)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.leading, CubbyTokens.Space.md)
            .frame(width: recipeWidth, alignment: .trailing)
    }

    private var recipeGroups: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.lg) {
            ForEach(recipes) { recipe in
                let ingredients = rows.filter { $0.cells[recipe.id] != nil }
                if !ingredients.isEmpty {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                        Text(recipe.name)
                            .font(.headline)
                            .accessibilityAddTraits(.isHeader)
                        ForEach(ingredients) { row in
                            Divider()
                            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(row.name).font(.body)
                                    Text(amountText(row.cells[recipe.id] ?? []) ?? "Amount not specified")
                                        .font(.subheadline.monospacedDigit())
                                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                                }
                                .accessibilityElement(children: .combine)
                                pantryToggle(row)
                            }
                        }
                    }
                    .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private func amountText(_ lines: [(amounts: [IngredientParser.Amount], scale: Double)]) -> String? {
        guard !lines.isEmpty else { return nil }
        let amounts = lines.compactMap { line in
            units.pick(line.amounts).flatMap {
                RecipeScaling.scaleAndFormat([$0], by: line.scale).first
            }
        }
        return amounts.isEmpty ? "Amount not specified" : amounts.joined(separator: " + ")
    }

    private func pantryToggle(_ row: MealMatrixRow) -> some View {
        let owned = have.contains(row.id)
        return Button {
            if owned { have.remove(row.id) } else { have.insert(row.id) }
        } label: {
            HStack(spacing: 3) {
                Image(.checkbox).symbolVariant(owned ? .fill : .none).font(.caption2)
                Text(owned ? "Have" : "Buy")
            }
            .font(.cubbyLabel)
            .foregroundStyle(owned ? CubbyTokens.positive : CubbyTokens.foreground)
            .frame(minWidth: 56, minHeight: CubbyTokens.hitTarget, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(row.name): \(owned ? "have" : "buy")")
        .accessibilityHint("Toggles have or buy")
    }
}

// MARK: - Menu

/// The table card: a double-ruled menu with each recipe as a course in serif, the other foods
/// and who ate them, then each diner's plate from `meal.nutrition`.
private struct MealMenuLens: View {
    let mealID: String
    let facts: MealSummaryFacts

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
            card
            if let hero = facts.figures.first {
                HeroFigureStripView(hero: hero, secondary: Array(facts.figures.dropFirst()))
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                SummaryBlockHeader("At the table")
                MealNutritionSlot(mealID: mealID)
            }
        }
    }

    private var card: some View {
        VStack(spacing: CubbyTokens.Space.md) {
            doubleRule
            Text(facts.date.map { $0.formatted(.dateTime.weekday(.wide).month(.wide).day()) } ?? "Menu")
                .cubbyEyebrow()
            if facts.recipes.isEmpty && facts.foods.isEmpty {
                Text("Nothing on the menu yet.")
                    .font(.cubbyEditorialBody.italic())
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
            }
            ForEach(facts.recipes) { recipe in
                NavigationLink(value: Route.entityDetail(.recipe, id: recipe.recipeID)) {
                    VStack(spacing: 2) {
                        Text(recipe.name)
                            .font(.cubbyEditorialHeadline)
                            .foregroundStyle(CubbyTokens.foreground)
                            .multilineTextAlignment(.center)
                        Text(course(recipe))
                            .font(.cubbyEditorialBody.italic())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                    .frame(maxWidth: .infinity, minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            if !facts.foods.isEmpty {
                Text("Also served").cubbyEyebrow().padding(.top, CubbyTokens.Space.xs)
                ForEach(facts.foods) { food in
                    Text(
                        [food.name, food.amount, food.eater.map { "for \($0)" }].compactMap { $0 }.joined(
                            separator: " · ")
                    )
                    .font(.cubbyEditorialBody)
                    .foregroundStyle(CubbyTokens.foreground)
                    .multilineTextAlignment(.center)
                }
            }
            doubleRule
        }
        .frame(maxWidth: .infinity)
    }

    private func course(_ recipe: MealSummaryFacts.Recipe) -> String {
        var parts = ["\(ValueFormat.number(recipe.scale))× batch"]
        if let calories = recipe.calories { parts.append(ValueFormat.kcal(calories.lower)) }
        return parts.joined(separator: " · ")
    }

    private var doubleRule: some View {
        VStack(spacing: 2) {
            SummaryRule()
            SummaryRule()
        }
    }
}
