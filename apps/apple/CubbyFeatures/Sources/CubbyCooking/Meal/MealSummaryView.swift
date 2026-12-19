import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The Meal Summary: the meal's photos, then Matrix | Menu, then each batch's yield and portions.
/// Matrix is the workbench before cooking (each recipe at its
/// meal scale, the ingredient × recipe checklist with a unit switch, the recipe cost
/// beside the meal's energy, and each diner's macros). Menu is the
/// table card after (courses in serif, what else was eaten and by whom, the diners' plates).
/// Matrix leads for a meal still ahead; Menu for one already eaten.
package struct MealSummaryView: View {
    let row: EntityRow
    @State private var mode: Mode

    enum Mode: Hashable { case matrix, menu }

    package init(row: EntityRow) {
        self.row = row
        // Upcoming meals open on the plan; past meals on the menu card.
        let initial: Mode = MealSummaryDay(raw: row.raw).isAhead() ? .matrix : .menu
        _mode = State(initialValue: initial)  // state-init-ok
    }

    package var body: some View {
        let facts = MealSummaryFacts(raw: row.raw)
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
            MealGallery(photos: MealPhotos.attachments(in: row))
            ChoiceStrip("Meal view", selection: $mode, options: [(.matrix, "Matrix"), (.menu, "Menu")])
                .accessibilityIdentifier("meal.summary.mode")
            switch mode {
            case .matrix: MealMatrixLens(mealID: row.id, facts: facts)
            case .menu: MealMenuLens(mealID: row.id, facts: facts)
            }
            MealYieldSection(mealID: row.id)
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
        let cost: MeasuredAmount
        let calories: MeasuredAmount
    }

    struct Food: Identifiable, Hashable {
        let id: String
        let name: String
        let eater: String?
        let amount: String?
    }

    let day: MealSummaryDay
    let recipes: [Recipe]
    let foods: [Food]
    let cost: MeasuredAmount
    let calories: MeasuredAmount
    let protein: MeasuredAmount

    init(raw: JSONValue) {
        day = MealSummaryDay(raw: raw)
        recipes = (raw["recipes"]?.arrayValue ?? []).enumerated().compactMap { index, item in
            guard let recipeID = item["recipeId"]?.stringValue ?? item["recipe"]?["id"]?.stringValue else {
                return nil
            }
            return Recipe(
                id: item["id"]?.stringValue ?? "\(index)", recipeID: recipeID,
                name: item["recipe"]?["name"]?.stringValue ?? recipeID,
                scale: item["scale"]?.doubleValue ?? 1,
                cost: MeasuredAmount(json: item["scaledTotals"]?["cost"]),
                calories: MeasuredAmount(json: item["scaledTotals"]?["macros"]?["calories"]))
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
        cost = MeasuredAmount(json: raw["totals"]?["cost"])
        calories = MeasuredAmount(json: raw["totals"]?["macros"]?["calories"])
        protein = MeasuredAmount(json: raw["totals"]?["macros"]?["protein"])
    }

    var figures: [SummaryFigure] {
        [
            SummaryFigure("Recipe cost", amount: cost, style: .currency, icon: .money),
            SummaryFigure("Energy", amount: calories, style: .calories, icon: .calories),
            SummaryFigure("Protein", amount: protein, style: .grams, icon: .protein),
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
    @State private var checked: Set<String> = []

    private var groupsByRecipe: Bool { typeSize >= .xxLarge }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
            if let hero = facts.figures.first {
                HeroFigureStripView(hero: hero, secondary: Array(facts.figures.dropFirst()))
            }
            recipeStrip
            matrix
            if !facts.recipes.isEmpty {
                if let day = facts.day.value {
                    MealStockBreakdown(mealID: mealID, day: day)
                        .id(day)
                } else {
                    OpenOnWebButton(
                        target: .route(path: "/meals/shopping-list", query: ["view": "matrix"]),
                        label: "Review the shopping list")
                }
            }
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
                SummaryBlockHeader("Recipe checklist")
                Text("Check off recipe ingredients here. Checks reset when you leave this view.")
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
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
                    checked: $checked)
            }
        } else if let failure {
            InlineLoadFailure(message: failure) { await loadPlans() }
        } else if !facts.recipes.isEmpty, plans.isEmpty {
            LoadingIndicator(label: "Loading ingredients")
        }
    }

    private func loadPlans() async {
        let ids = MealRecipePlanLoader.missingRecipeIDs(recipes: facts.recipes, existing: plans)
        guard !ids.isEmpty else { return }
        let client = appModel.client
        do {
            let loaded = try await MealRecipePlanLoader.load(ids: ids, client: client)
            try Task.checkCancellation()
            for (id, plan) in loaded {
                plans[id] = plan
            }
            failure = nil
        } catch {
            guard !Task.isCancelled else { return }
            Diagnostics.report(error, context: "meal.summary.recipes")
            failure = error.userMessage
        }
    }
}

/// Fetches recipe detail rows concurrently for `MealMatrixLens`, preserving the exact deterministic
/// order of `ids` while bounding fan-out on unusually large meals.
enum MealRecipePlanLoader {
    /// Typical meals have 1–6 recipes and finish in one parallel wave; larger meals bound fan-out.
    static let maxConcurrentRequests = 8

    /// Distinct recipe IDs in `recipes` declaration order that are not already loaded in `existing`.
    static func missingRecipeIDs(
        recipes: [MealSummaryFacts.Recipe],
        existing: [String: RecipeCookPlan]
    ) -> [String] {
        var seen: Set<String> = []
        return recipes.compactMap { recipe in
            let id = recipe.recipeID
            guard existing[id] == nil, seen.insert(id).inserted else { return nil }
            return id
        }
    }

    /// Loads `RecipeCookPlan`s from `client.row` concurrently and returns pairs in `ids` order.
    static func load(
        ids: [String],
        client: CubbyClient,
        maxConcurrent: Int = maxConcurrentRequests
    ) async throws -> [(id: String, plan: RecipeCookPlan)] {
        let descriptor = EntityCatalog[.recipe]
        return try await load(ids: ids, maxConcurrent: maxConcurrent) { id in
            guard let row = try await client.row(descriptor, id: id) else { return nil }
            return RecipeCookPlan(recipe: row.raw)
        }
    }

    static func load(
        ids: [String],
        maxConcurrent: Int = maxConcurrentRequests,
        fetch: @escaping @Sendable (String) async throws -> RecipeCookPlan?
    ) async throws -> [(id: String, plan: RecipeCookPlan)] {
        guard !ids.isEmpty else { return [] }
        let limit = max(1, min(maxConcurrent, ids.count))
        let byIndex = try await withThrowingTaskGroup(
            of: (Int, RecipeCookPlan?).self,
            returning: [Int: RecipeCookPlan].self
        ) { group in
            var nextIndex = 0
            while nextIndex < limit {
                let index = nextIndex
                let id = ids[index]
                nextIndex += 1
                group.addTask {
                    try Task.checkCancellation()
                    let plan = try await fetch(id)
                    try Task.checkCancellation()
                    return (index, plan)
                }
            }

            var loaded: [Int: RecipeCookPlan] = [:]
            while let (index, plan) = try await group.next() {
                if let plan { loaded[index] = plan }
                if nextIndex < ids.count {
                    let queuedIndex = nextIndex
                    let id = ids[queuedIndex]
                    nextIndex += 1
                    group.addTask {
                        try Task.checkCancellation()
                        let plan = try await fetch(id)
                        try Task.checkCancellation()
                        return (queuedIndex, plan)
                    }
                }
            }
            return loaded
        }
        return ids.enumerated().compactMap { index, id in
            byIndex[index].map { (id: id, plan: $0) }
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
            if recipe.calories.bounds != nil || recipe.calories.hasPending {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                    NutritionMetricIcon(icon: .calories)
                    Text(MeasuredText.label(recipe.calories, style: .calories))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .accessibilityLabel(MeasuredText.spoken(recipe.calories, style: .calories))
                }
            }
            if recipe.cost.bounds != nil || recipe.cost.hasPending {
                Text(MeasuredText.label(recipe.cost, style: .currency))
                    .font(.cubbyData)
                    .accessibilityLabel("Cost \(MeasuredText.spoken(recipe.cost, style: .currency))")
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
    @Binding var checked: Set<String>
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
                    Text("Checklist").padding(.leading, CubbyTokens.Space.md)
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
                        checklistToggle(row)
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
                                checklistToggle(row)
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

    private func checklistToggle(_ row: MealMatrixRow) -> some View {
        let isChecked = checked.contains(row.id)
        return Button {
            if isChecked { checked.remove(row.id) } else { checked.insert(row.id) }
        } label: {
            HStack(spacing: 3) {
                Image(.checkbox).symbolVariant(isChecked ? .fill : .none).font(.caption2)
                Text(isChecked ? "Checked" : "Unchecked")
            }
            .font(.cubbyLabel)
            .foregroundStyle(isChecked ? CubbyTokens.positive : CubbyTokens.foreground)
            .frame(minWidth: 56, minHeight: CubbyTokens.hitTarget, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(row.name)
        .accessibilityValue(isChecked ? "Checked" : "Unchecked")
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
            Text(
                facts.day.value.flatMap { DatePresentation.format(day: $0, as: .weekdayLongMonthDay) }
                    ?? "Menu"
            )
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
        if recipe.calories.bounds != nil {
            parts.append(MeasuredText.label(recipe.calories, style: .calories))
        }
        return parts.joined(separator: " · ")
    }

    private var doubleRule: some View {
        VStack(spacing: 2) {
            SummaryRule()
            SummaryRule()
        }
    }
}
